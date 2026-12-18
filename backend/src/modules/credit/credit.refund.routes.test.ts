import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import {
  DECEMBER,
  DEPOSIT,
  TODAY,
  creditOn,
  settledLease,
  settlementLease,
  stateOf,
} from '../../test/depositHelpers.js';
import { addCredit, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 27c: refunding credit with nowhere to go, undoing one, and the rules that keep an
// archived tenant owed nothing. NOW is 12:00 on 17 Dec in India; leases end today. Deposit
// refunds are in deposits.refunds.routes.test.ts.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

// A token for the Owner the lease helper made, signed at the current (fake) time.
async function freshOwnerToken(): Promise<string> {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

async function statementOf(owner: string, leaseId: string) {
  const res = await api(owner).get(`/leases/${leaseId}/credit`);
  expect(res.status).toBe(200);
  return res.body;
}

describe('POST /leases/:id/credit/refunds', () => {
  it('refunds credit that appeared after settling: numbered, on the statement, audited', async () => {
    const s = await settledLease(); // RFD-2026-000001 was the deposit's refund
    await s.creditNote(s.november, 200_000); // late: the deposit is final, so it stays
    expect(await s.lease()).toMatchObject({
      creditBalancePaise: 200_000,
      allowedActions: ['RAISE_CHARGE', 'GENERATE_RENT', 'REFUND_CREDIT'],
    });

    const res = await s.refundCredit(200_000);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      created: true,
      credit: { applied: [], balancePaise: 0, sweptPaise: 0 },
      lease: { creditBalancePaise: 0, allowedActions: ['RAISE_CHARGE', 'GENERATE_RENT'] },
    });
    const { items } = await statementOf(s.owner, s.leaseId);
    expect(items[0]).toMatchObject({
      id: res.body.refundId,
      type: 'REFUND',
      amountPaise: -200_000,
      balanceAfterPaise: 0,
      occurredOn: TODAY,
      creditNoteNumber: null,
      refund: {
        id: res.body.refundId,
        number: 'RFD-2026-000002', // one series with deposit refunds
        method: 'UPI',
        reference: 'UTR 4021 7788 1290',
        payee: { id: s.priya, name: 'Priya Sharma' },
      },
      reversedById: null,
      allowedActions: ['REVERSE'],
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'CREDIT_TRANSACTION_CREATED' },
    });
    expect(audit).toMatchObject({
      entityType: 'LEASE',
      entityId: s.leaseId,
      before: { creditBalancePaise: 200_000 },
      after: {
        type: 'REFUND',
        number: 'RFD-2026-000002',
        creditTransactionId: res.body.refundId,
        amountPaise: -200_000,
        creditBalancePaise: 0,
        creditApplied: [],
        creditSweep: null,
      },
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('is numbered in the year it is recorded, not the year it was paid', async () => {
    const s = await settledLease(); // RFD-2026-000001 was the deposit's refund
    await s.creditNote(s.november, 200_000);
    vi.setSystemTime(new Date('2027-01-02T06:30:00.000Z')); // recorded after New Year
    const owner = await freshOwnerToken(); // the first one expired 15 minutes after it was made

    const res = await api(owner).post(
      `/leases/${s.leaseId}/credit/refunds`,
      s.refundBody(200_000, { paidOn: '2026-12-31' }),
    );
    expect(res.status).toBe(201);
    const row = await prisma.creditTransaction.findUniqueOrThrow({
      where: { id: res.body.refundId },
    });
    expect(row.number).toBe('RFD-2027-000001');
  });

  it('a lease that ended with no deposit refunds its credit the same way', async () => {
    const s = await settlementLease({ depositPaise: 0 });
    await s.end();
    await s.creditNote(s.november, 300_000);
    expect((await s.lease()).allowedActions).toContain('REFUND_CREDIT');
    expect((await s.refundCredit(300_000)).status).toBe(201);
    expect(await creditOn(s.leaseId)).toBe(0);
    await expectLedgerConsistent(s.leaseId);
  });

  it('refuses while the deposit is being settled, and on a live lease', async () => {
    const s = await settlementLease();
    await addCredit(s.leaseId, 500_000);
    const live = await s.refundCredit(100);
    expect(live.status).toBe(409);
    expect(live.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        'This lease is ACTIVE, so its credit pays its next bill. Credit is refunded once the lease has ended.',
    });
    expect((await s.lease()).allowedActions).not.toContain('REFUND_CREDIT');

    const lostKey = await s.charge(500_000, 'Lost key'); // the credit pays it
    await s.end();
    await s.reverseCreditOn(lostKey); // credit waits beside the deposit being settled
    expect((await s.lease()).allowedActions).not.toContain('REFUND_CREDIT');
    const settling = await s.refundCredit(100);
    expect(settling.status).toBe(409);
    expect(settling.body.error.message).toBe(
      "This lease's deposit is being settled, and credit on the lease joins it. Refund it from the deposit.",
    );
    expect(await creditOn(s.leaseId)).toBe(500_000);
  });

  it('pays what the lease still owes first, and refunds only the rest', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 300_000);
    const cleaning = await s.charge(100_000, 'Cleaning'); // paid by the credit
    await s.reverseCreditOn(cleaning); // owed again; ₹3,000 credit waits

    const over = await s.refundCredit(300_000);
    expect(over.status).toBe(400);
    expect(over.body.error.details).toEqual([
      {
        path: ['amountPaise'],
        message: '₹2,000 of credit is left on this lease, after paying INV-2026-000001.',
      },
    ]);
    expect(await stateOf(cleaning)).toEqual(['ISSUED', 0]); // rolled back with the refusal

    const res = await s.refundCredit(200_000);
    expect(res.status).toBe(201);
    expect(res.body.credit).toMatchObject({
      applied: [{ invoiceId: cleaning, amountPaise: 100_000 }],
      balancePaise: 0,
    });
    expect(await stateOf(cleaning)).toEqual(['PAID', 100_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a retry returns the first refund; the same requestId on the other kind is refused', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 200_000);
    const body = s.refundBody(100_000);
    const post = (b: object) => api(s.owner).post(`/leases/${s.leaseId}/credit/refunds`, b);

    const [first, again] = [await post(body), await post(body)];
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toMatchObject({
      created: false,
      refundId: first.body.refundId,
      credit: { balancePaise: 100_000 },
    });
    const other = await post({ ...body, payeeTenantId: randomUUID() });
    expect(other.status).toBe(400);
    expect(other.body.error.details[0].path).toEqual(['requestId']);

    // The deposit's refund used its own requestId; sending that one here is a client bug.
    const depositRefund = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'REFUND' },
    });
    const crossed = await post({ ...body, requestId: depositRefund.requestId });
    expect(crossed.status).toBe(400);
    expect(await prisma.creditTransaction.count({ where: { type: 'REFUND' } })).toBe(1);
  });
});

describe('POST /leases/:id/credit/refunds/:refundId/reverse', () => {
  it('undoes a refund that bounced: the credit is back and pays what is owed first; once only', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 300_000);
    const refund = await s.refundCredit(300_000);
    const late = await s.charge(100_000, 'Broken tap'); // nothing to pay it with now

    const res = await s.reverseCreditRefund(refund.body.refundId);
    expect(res.status).toBe(200);
    expect(res.body.credit).toMatchObject({
      applied: [{ invoiceId: late, amountPaise: 100_000 }],
      balancePaise: 200_000,
    });
    expect(res.body.lease).toMatchObject({
      creditBalancePaise: 200_000,
      allowedActions: expect.arrayContaining(['REFUND_CREDIT']),
    });
    const { items } = await statementOf(s.owner, s.leaseId);
    const reversal = items.find((row: { type: string }) => row.type === 'REFUND_REVERSAL');
    expect(reversal).toMatchObject({
      amountPaise: 300_000,
      reason: 'The transfer bounced',
      refund: { number: 'RFD-2026-000002' }, // the refund it undid
      allowedActions: [],
    });
    expect(items.find((row: { type: string }) => row.type === 'REFUND')).toMatchObject({
      reversedById: reversal.id,
      allowedActions: [],
    });

    const twice = await s.reverseCreditRefund(refund.body.refundId);
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('RFD-2026-000002 is already reversed.');
    // A deposit refund isn't this lease's credit refund.
    const depositRefund = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'REFUND' },
    });
    expect((await s.reverseCreditRefund(depositRefund.id)).status).toBe(404);
    await expectLedgerConsistent(s.leaseId);
  });

  it('refuses while a member is archived: the credit would be owed to them', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 200_000);
    const refund = await s.refundCredit(200_000);
    expect((await api(s.owner).post(`/tenants/${s.priya}/archive`, {})).status).toBe(200);

    const res = await s.reverseCreditRefund(refund.body.refundId);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Priya Sharma is archived. Unarchive them before reversing this refund.',
    });
    expect(await creditOn(s.leaseId)).toBe(0);
  });
});

describe('an archived tenant is owed nothing', () => {
  it('credit not refunded blocks the archive, naming the flat and the amount', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 200_000);

    const blocked = await api(s.owner).post(`/tenants/${s.priya}/archive`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have credit not refunded: flat 101 (₹2,000). First refund the credit.",
    });
    await s.refundCredit(200_000);
    expect((await api(s.owner).post(`/tenants/${s.priya}/archive`, {})).status).toBe(200);
  });

  it('credit on a live lease is left to the open-lease blocker, even with no deposit', async () => {
    const s = await settlementLease({ depositPaise: 0 });
    await addCredit(s.leaseId, 500_000);
    const live = await api(s.owner).post(`/tenants/${s.priya}/archive`, {});
    expect(live.status).toBe(409);
    expect(live.body.error.message).toContain('open leases: flat 101');
    expect(live.body.error.message).not.toContain('credit');
  });

  it('credit beside a deposit being settled is left to the deposit blocker', async () => {
    const s = await settlementLease();
    await addCredit(s.leaseId, 500_000);
    const lostKey = await s.charge(500_000, 'Lost key'); // the credit pays it
    await s.end();
    await s.reverseCreditOn(lostKey); // credit waits beside the deposit being settled
    const settling = await api(s.owner).post(`/tenants/${s.priya}/archive`, {});
    expect(settling.status).toBe(409);
    expect(settling.body.error.message).toContain('unsettled deposits: flat 101 (IN_SETTLEMENT)');
    expect(settling.body.error.message).not.toContain('credit not refunded');
  });

  it('CREDIT_SPENT names a refund that paid out a payment`s credit, and what to do if it was real', async () => {
    const s = await settledLease();
    // ₹3,000 handed over after the settlement: November is paid, so all of it is credit.
    const cash = await api(s.owner).post(`/invoices/${s.november}/payments`, {
      method: 'CASH',
      amountPaise: 300_000,
      paidOn: TODAY,
      payerTenantId: s.priya,
      requestId: randomUUID(),
    });
    expect(cash.status).toBe(201);
    await s.refundCredit(300_000);

    const res = await api(s.owner).post(`/payments/${cash.body.payment.id}/reverse`, {
      reason: 'Never received',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'CREDIT_SPENT',
      message: `₹3,000 of the credit from ${cash.body.payment.receiptNumber} has been used. First reverse: refund RFD-2026-000002 (₹3,000). Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back.`,
    });
  });

  it('the whole story: deduct, undo, redo, split the refund, settle, late credit, refund it, archive', async () => {
    const s = await settlementLease({ decemberPaid: false, roommate: true });
    await s.end();
    const painting = await s.charge(400_000, 'Repainting the bedroom');

    await s.deduct(s.december, DECEMBER);
    const wrong = await s.deduct(painting, 300_000); // should have been ₹4,000
    await api(s.owner).post(`/payments/${wrong.payment.id}/reverse`, { reason: 'Wrong amount' });
    await s.deduct(painting, 400_000);

    const screen = await s.screen();
    expect(screen.settlement).toMatchObject({ unpaid: [], refundDuePaise: 3_900_000 });
    expect((await s.refund(2_000_000)).status).toBe(201);
    expect(
      (await s.refund(1_900_000, { payeeTenantId: s.rahul, method: 'CASH', reference: undefined }))
        .status,
    ).toBe(201);
    const settled = await s.settle();
    expect(settled.body.deposit).toMatchObject({
      status: 'SETTLED',
      outcome: 'PARTIALLY_REFUNDED',
      totals: {
        collectedPaise: DEPOSIT,
        deductedPaise: DECEMBER + 400_000,
        refundedPaise: 3_900_000,
      },
    });

    await s.creditNote(s.november, 150_000); // the lift was broken in November
    expect(await creditOn(s.leaseId)).toBe(150_000);
    const blocked = await api(s.owner).post(`/tenants/${s.rahul}/archive`, {});
    expect(blocked.status).toBe(409);
    const refund = await s.refundCredit(150_000, { payeeTenantId: s.rahul });
    expect(refund.status).toBe(201);
    expect(await prisma.depositTransaction.count({ where: { type: 'REFUND' } })).toBe(2);
    const numbers = [
      ...(await prisma.depositTransaction.findMany({ where: { type: 'REFUND' } })),
      ...(await prisma.creditTransaction.findMany({ where: { type: 'REFUND' } })),
    ].map((row) => row.number);
    expect(numbers.sort()).toEqual(['RFD-2026-000001', 'RFD-2026-000002', 'RFD-2026-000003']);

    for (const tenant of [s.priya, s.rahul!]) {
      expect((await api(s.owner).post(`/tenants/${tenant}/archive`, {})).status).toBe(200);
    }
    await expectLedgerConsistent(s.leaseId);
  });
});
