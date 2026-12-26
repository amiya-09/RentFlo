import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayBusyError, GatewayError } from '../../lib/AppError.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, creditOn } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, newTenant } from '../../test/leaseHelpers.js';
import { capture, moneyRows, payIdOf } from '../../test/onlinePaymentHelpers.js';
import { drawnBy } from '../../test/pdfHelpers.js';
import { me, recordCash, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { finish, onlineLease, razorpayRefundOf } from '../../test/razorpayRefundHelpers.js';

// Piece 38c: method RAZORPAY on POST /deposits/:id/refunds and POST /leases/:id/credit/refunds.
// Books first, then Razorpay. Priya paid December (₹17,000) online today; the lease ends today.
// NOW is 12:00 on 17 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');
const REASON = 'Your account does not have enough balance to carry out the refund operation.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Lease = Awaited<ReturnType<typeof onlineLease>>;

async function depositIdOf(leaseId: string): Promise<string> {
  return (await prisma.deposit.findUniqueOrThrow({ where: { leaseId } })).id;
}

// A refund through Razorpay, as the form sends it.
function body(amountPaise: number, sourcePaymentId: string, requestId: string = randomUUID()) {
  return { requestId, amountPaise, method: 'RAZORPAY', sourcePaymentId };
}

async function fromDeposit(
  s: Lease,
  amountPaise: number,
  sourceId = s.sourceId,
  requestId?: string,
) {
  const depositId = await depositIdOf(s.leaseId);
  return api(s.owner).post(
    `/deposits/${depositId}/refunds`,
    body(amountPaise, sourceId, requestId),
  );
}

function fromCredit(s: Lease, amountPaise: number, sourceId = s.sourceId) {
  return api(s.owner).post(`/leases/${s.leaseId}/credit/refunds`, body(amountPaise, sourceId));
}

// Settled, with ₹3,000 of late credit to refund.
async function withLateCredit(): Promise<Lease> {
  const s = await onlineLease();
  await s.end();
  expect((await s.refund(DEPOSIT)).status).toBe(201);
  expect((await s.settle()).status).toBe(200);
  await s.creditNote(s.november, 300_000);
  return s;
}

// Asha's lease on the other flat, with her December rent paid online.
async function paymentOnAnotherLease(s: Lease): Promise<string> {
  const asha = await newTenant(s.owner, 'Asha Iyer', 'asha.iyer@example.com');
  const leaseId = await addLeaseWithRoster(
    s.otherFlatId,
    'ACTIVE',
    [{ tenantId: asha, role: 'PRIMARY' }],
    {
      startDate: '2026-12-01',
      endDate: '2027-11-30',
      monthlyRentPaise: 2_000_000,
      depositPaise: 0,
    },
  );
  const invoice = await addInvoice(leaseId, 950, {
    type: 'RENT',
    status: 'ISSUED',
    totalPaise: 2_000_000,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
  });
  const paymentId = await addPendingPayment(invoice, 2_000_000, asha);
  expect((await capture(paymentId)).outcome).toBe('APPLIED');
  return paymentId;
}

describe('from the deposit', () => {
  it('201: written first, then sent with our id as the key; to whoever paid, dated today', async () => {
    const s = await onlineLease();
    await s.end();
    const res = await fromDeposit(s, 1_000_000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      created: true,
      warnings: [],
      razorpayRefund: {
        number: 'RFD-2026-000001',
        state: 'PROCESSED',
        amountPaise: 1_000_000,
        sourcePaymentId: s.sourceId,
        failureReason: null,
      },
      deposit: { status: 'IN_SETTLEMENT', balancePaise: DEPOSIT - 1_000_000 },
    });
    const row = await razorpayRefundOf(res.body.razorpayRefund.id);
    expect(row).toMatchObject({
      depositTransactionId: res.body.refundId,
      razorpayPaymentId: payIdOf(s.sourceId),
    });
    expect(fakeRazorpay.refundRequests).toEqual([row.id]);
    expect(fakeRazorpay.refunds).toMatchObject([
      { paymentId: payIdOf(s.sourceId), amountPaise: 1_000_000, ourRefundId: row.id },
    ]);

    const entry = res.body.deposit.statement.find(
      (line: { id: string }) => line.id === res.body.refundId,
    );
    expect(entry).toMatchObject({
      type: 'REFUND',
      refundMethod: 'RAZORPAY',
      reference: null, // Razorpay's id stays on RazorpayRefund
      occurredOn: '2026-12-17',
      payee: { id: s.priya, name: 'Priya Sharma' },
      razorpay: { id: row.id, state: 'PROCESSED', razorpayRefundId: row.razorpayRefundId },
      allowedActions: [], // never the Owner's REVERSE
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DEPOSIT_TRANSACTION_CREATED', after: { path: ['type'], equals: 'REFUND' } },
    });
    expect(audit.after).toMatchObject({ method: 'RAZORPAY', razorpayRefundRowId: row.id });
    await expectLedgerConsistent(s.leaseId);
  });

  it('pending: CHECK on the row, and settling waits for Razorpay (REFUND_IN_PROGRESS)', async () => {
    const s = await onlineLease();
    await s.end();
    expect((await s.refund(DEPOSIT - 1_000_000)).status).toBe(201); // the rest, by hand
    fakeRazorpay.answerRefunds('pending');
    const res = await fromDeposit(s, 1_000_000);
    expect(res.status).toBe(201);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'PENDING' });
    const entry = res.body.deposit.statement.at(-1);
    expect(entry).toMatchObject({ razorpay: { state: 'PENDING' }, allowedActions: ['CHECK'] });
    expect(res.body.deposit.allowedActions).not.toContain('SETTLE'); // ₹0, but not yet

    const settle = await s.settle();
    expect(settle.status).toBe(409);
    expect(settle.body.error).toEqual({
      code: 'REFUND_IN_PROGRESS',
      message:
        "RFD-2026-000002 (₹10,000) through Razorpay isn't finished yet. Check, or wait: Razorpay takes up to 5 working days.",
    });

    await finish(res.body.razorpayRefund.id, {
      status: 'processed',
      razorpayRefundId: res.body.razorpayRefund.razorpayRefundId,
    });
    expect((await s.screen()).allowedActions).toContain('SETTLE');
    expect((await s.settle()).status).toBe(200);
    await expectLedgerConsistent(s.leaseId);
  });

  it('refused at once: still 201, undone, and the warning says why', async () => {
    const s = await onlineLease();
    await s.end();
    fakeRazorpay.answerRefunds({ refuse: REASON });
    const res = await fromDeposit(s, 1_000_000);
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([
      {
        code: 'RAZORPAY_REFUSED',
        message: `Razorpay refused RFD-2026-000001 (₹10,000): ${REASON} It was undone, so the money is back where it was. Refund it another way, or try again later.`,
      },
    ]);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'FAILED', failureReason: REASON });
    expect(res.body.deposit.balancePaise).toBe(DEPOSIT);
    expect(res.body.deposit.statement.slice(-2)).toMatchObject([
      { type: 'REFUND', reversedById: expect.any(String), allowedActions: [] },
      { type: 'REFUND_REVERSAL', reason: `Razorpay couldn't send it: ${REASON}` },
    ]);
    // A failed refund isn't room used: the payment can carry it again.
    expect((await fromDeposit(s, 1_700_000)).status).toBe(201);
    await expectLedgerConsistent(s.leaseId);
  });

  it('no answer: still 201, REQUESTED, and the poll will send it with the same key', async () => {
    const s = await onlineLease();
    await s.end();
    fakeRazorpay.answerRefunds(new GatewayError());
    const res = await fromDeposit(s, 1_000_000);
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([
      {
        code: 'RAZORPAY_NO_ANSWER',
        message:
          "RFD-2026-000001 is recorded, but Razorpay didn't answer. The app asks again within 15 minutes; you can also check it.",
      },
    ]);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'REQUESTED', razorpayRefundId: null });
    expect(res.body.deposit.balancePaise).toBe(DEPOSIT - 1_000_000); // in the books already
  });

  it('Razorpay rate-limits us (429): still 201, REQUESTED, with its own warning; the poll sends it', async () => {
    const s = await onlineLease();
    await s.end();
    fakeRazorpay.answerRefunds(new GatewayBusyError(60));
    const res = await fromDeposit(s, 1_000_000);
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([
      {
        code: 'RAZORPAY_BUSY',
        message:
          "RFD-2026-000001 is recorded, but Razorpay is getting too many requests right now, so it isn't sent yet. The app sends it within the hour; you can also check it.",
      },
    ]);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'REQUESTED', razorpayRefundId: null });
    expect(res.body.deposit.balancePaise).toBe(DEPOSIT - 1_000_000);
  });

  it('a retry with the same requestId gets the same refund and sends nothing; another source is refused', async () => {
    const s = await onlineLease();
    const charge = await s.charge(500_000);
    const second = await addPendingPayment(charge, 500_000, s.priya); // Priya's other online payment
    expect((await capture(second)).outcome).toBe('APPLIED');
    await s.end();
    const requestId = randomUUID();
    const first = await fromDeposit(s, 1_000_000, s.sourceId, requestId);
    expect(first.status).toBe(201);
    const again = await fromDeposit(s, 1_000_000, s.sourceId, requestId);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      created: false,
      refundId: first.body.refundId,
      razorpayRefund: { id: first.body.razorpayRefund.id, state: 'PROCESSED' },
      warnings: [],
    });
    expect(fakeRazorpay.refundRequests).toHaveLength(1);

    const other = await fromDeposit(s, 1_000_000, second, requestId);
    expect(other.status).toBe(400);
    expect(other.body.error.details).toEqual([
      {
        path: ['requestId'],
        message: 'This request was already used for something else. Reload the form and try again.',
      },
    ]);
    expect(fakeRazorpay.refundRequests).toHaveLength(1);
  });

  it('the Owner`s reversal is refused: undone only when Razorpay reports it failed', async () => {
    const s = await onlineLease();
    await s.end();
    const res = await fromDeposit(s, 1_000_000);
    const before = await moneyRows();
    const reverse = await s.reverseRefund(res.body.refundId);
    expect(reverse.status).toBe(409);
    expect(reverse.body.error).toEqual({
      code: 'NOT_REVERSIBLE',
      message:
        "RFD-2026-000001 went through Razorpay, so it's undone only if Razorpay reports that it failed. Check it to see where it stands.",
    });
    expect(await moneyRows()).toEqual(before);
  });
});

describe('which payment it goes back through (400 at sourcePaymentId)', () => {
  async function refused(res: { status: number; body: { error: { details: unknown } } }) {
    expect(res.status).toBe(400);
    return res.body.error.details;
  }

  it('the payment`s room: its amount less what went back through it and hasn`t failed', async () => {
    const s = await onlineLease();
    await s.end();
    expect((await fromDeposit(s, 1_000_000)).status).toBe(201);
    const row = (await api(s.owner).get(`/payments?leaseId=${s.leaseId}`)).body.items.find(
      (item: { id: string }) => item.id === s.sourceId,
    );
    expect(row.refundablePaise).toBe(700_000);
    expect(row.captureRefund).toBeNull(); // a refund went through it, but not of a capture problem

    const before = await moneyRows();
    expect(await refused(await fromDeposit(s, 700_001))).toEqual([
      {
        path: ['sourcePaymentId'],
        message: expect.stringMatching(
          /^At most ₹7,000 of RCPT-2026-\d{6} can still go back through Razorpay\.$/,
        ),
      },
    ]);
    expect((await fromDeposit(s, 700_000)).status).toBe(201);
    expect(await refused(await fromDeposit(s, 100))).toEqual([
      {
        path: ['sourcePaymentId'],
        message: expect.stringMatching(
          /^All of RCPT-2026-\d{6} has gone back through Razorpay already\. Choose another payment\.$/,
        ),
      },
    ]);
    expect(fakeRazorpay.refundRequests).toHaveLength(2); // the refused ones never reach Razorpay
    expect((await moneyRows()).depositRows.length).toBe(before.depositRows.length + 1);
  });

  it('only an online payment of this lease that went through, by a member, paid within 6 months', async () => {
    const s = await onlineLease();
    const asha = await newTenant(s.owner, 'Asha Rao', 'asha@example.com'); // not on the lease
    const charge = await s.charge(800_000);
    const offline = await recordCash(s.owner, charge, s.priya, 300_000);
    const byAsha = await addPendingPayment(charge, 500_000, asha);
    expect((await capture(byAsha)).outcome).toBe('APPLIED');
    await s.end();
    const elsewhere = await paymentOnAnotherLease(s);

    const cases: [string, string][] = [
      [
        offline,
        'Only an online payment that went through can carry a refund back. Refund by cash, UPI or bank transfer instead.',
      ],
      [
        byAsha,
        "Whoever made this payment isn't on this lease, so the money can't go back through it.",
      ],
      [elsewhere, 'Choose an online payment made on this lease.'],
      [randomUUID(), 'Choose an online payment made on this lease.'],
    ];
    for (const [sourceId, message] of cases) {
      expect(await refused(await fromDeposit(s, 100_000, sourceId)), message).toEqual([
        { path: ['sourcePaymentId'], message },
      ]);
    }
    await prisma.payment.update({
      where: { id: s.sourceId },
      data: { paidAt: new Date(NOW.getTime() - 181 * 24 * 60 * 60_000) },
    });
    expect(await refused(await fromDeposit(s, 100_000))).toEqual([
      {
        path: ['sourcePaymentId'],
        message:
          "Razorpay can't refund a payment more than 6 months old. Choose a later payment, or refund by bank transfer.",
      },
    ]);
    const listed = (await api(s.owner).get(`/payments?leaseId=${s.leaseId}`)).body.items;
    const refundable = Object.fromEntries(
      listed.map((item: { id: string; refundablePaise: number | null }) => [
        item.id,
        item.refundablePaise,
      ]),
    );
    expect(refundable).toMatchObject({ [s.sourceId]: 0, [byAsha]: 500_000, [offline]: null });
    expect(fakeRazorpay.refundRequests).toEqual([]);
  });

  it('a body is one kind or the other: no payee, day or reference through Razorpay', async () => {
    const s = await onlineLease();
    await s.end();
    const depositId = await depositIdOf(s.leaseId);
    const res = await api(s.owner).post(`/deposits/${depositId}/refunds`, {
      ...body(100_000, s.sourceId),
      payeeTenantId: s.priya,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.details)).toContain('payeeTenantId');
  });
});

describe('from lease credit', () => {
  it('201 with the lease; pending shows CHECK, never REVERSE; refused gives the credit back', async () => {
    const s = await withLateCredit();
    fakeRazorpay.answerRefunds('pending');
    const res = await fromCredit(s, 300_000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      created: true,
      warnings: [],
      lease: { id: s.leaseId, creditBalancePaise: 0 },
      razorpayRefund: { number: 'RFD-2026-000002', state: 'PENDING' },
    });
    const credit = (await api(s.owner).get(`/leases/${s.leaseId}/credit`)).body;
    expect(credit.items[0]).toMatchObject({
      type: 'REFUND',
      refund: { method: 'RAZORPAY', reference: null, razorpay: { state: 'PENDING' } },
      allowedActions: ['CHECK'],
    });
    const reverse = await s.reverseCreditRefund(res.body.refundId);
    expect(reverse.status).toBe(409);
    expect(reverse.body.error.code).toBe('NOT_REVERSIBLE');

    await finish(res.body.razorpayRefund.id, {
      status: 'failed',
      razorpayRefundId: res.body.razorpayRefund.razorpayRefundId,
      reason: 'Payment is under dispute',
    });
    expect(await creditOn(s.leaseId)).toBe(300_000);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a credit refund only goes back through this lease`s payments', async () => {
    const s = await withLateCredit();
    const res = await fromCredit(s, 100_000, await paymentOnAnotherLease(s));
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      { path: ['sourcePaymentId'], message: 'Choose an online payment made on this lease.' },
    ]);
  });
});

describe('what waits for an unfinished refund', () => {
  it('archiving the payee: blocked until Razorpay finishes it', async () => {
    const s = await withLateCredit();
    fakeRazorpay.answerRefunds('pending');
    const res = await fromCredit(s, 300_000);
    expect(res.body.razorpayRefund.state).toBe('PENDING');
    vi.setSystemTime(new Date(NOW.getTime() + 24 * 60 * 60_000)); // her last day has passed
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const token = await signAccessToken({ userId: owner.id, role: 'OWNER' }); // s.owner's has expired

    const archive = () => api(token).post(`/tenants/${s.priya}/archive`, {});
    const blocked = await archive();
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have refunds through Razorpay in progress: RFD-2026-000002. First wait for Razorpay to finish the refunds.",
    });

    await finish(res.body.razorpayRefund.id, {
      status: 'processed',
      razorpayRefundId: res.body.razorpayRefund.razorpayRefundId,
    });
    expect((await archive()).status).toBe(200);
  });
});

describe('what the receipt and the portal say', () => {
  it('the receipt: one line per refund, "on its way" while pending, failed ones left out', async () => {
    await prisma.appSettings.create({
      data: { id: 1, businessName: 'Sunrise Rentals', businessAddress: '12 MG Road' },
    });
    const s = await onlineLease();
    await s.end();
    fakeRazorpay.answerRefunds('pending', 'processed', { refuse: REASON });
    for (const amountPaise of [500_000, 300_000, 200_000]) {
      expect((await fromDeposit(s, amountPaise)).status).toBe(201);
    }
    const { result, texts } = await drawnBy(() =>
      api(s.owner).get(`/payments/${s.sourceId}/receipt`),
    );
    expect(result.status).toBe(200); // still a valid receipt: the money did arrive
    const lines = [
      "₹5,000 is on its way back to the same account through Razorpay, as a refund of the lease's deposit (RFD-2026-000001).",
      "Razorpay sent ₹3,000 back to the same account on 17 December 2026 as a refund of the lease's deposit (RFD-2026-000002).",
    ];
    expect(texts.filter((text) => text.includes('Razorpay'))).toEqual(lines);
    const all = texts.join('\n');
    expect(all).not.toContain('RFD-2026-000003'); // refused, undone: not on the receipt
    expect(all).not.toMatch(/REFUNDED|paid back|no longer valid/i);
  });

  it('the portal: method RAZORPAY and how far it got, never Razorpay`s ids', async () => {
    const s = await onlineLease();
    await s.end();
    fakeRazorpay.answerRefunds('pending');
    await fromDeposit(s, 1_000_000);
    const res = await me(await tokenOf(s.priya), `/leases/${s.leaseId}/deposit`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const refund = JSON.stringify(res.body);
    expect(refund).toContain('"razorpay":{"state":"ON_ITS_WAY"}');
    expect(refund).toContain('"method":"RAZORPAY"');
    expect(refund).not.toMatch(/rfnd_|pay_/);
  });
});
