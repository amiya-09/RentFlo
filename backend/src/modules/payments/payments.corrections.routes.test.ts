import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  DECEMBER,
  DEPOSIT,
  TODAY,
  creditOn,
  settlementLease,
  stateOf,
  type SettlementLease,
} from '../../test/depositHelpers.js';
import { expectLedgerConsistent, invoiceNumber } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 27d: correcting a payment while the deposit is being settled, against the real app and
// test Postgres. Swept overpayments while IN_SETTLEMENT are in credit.late.routes.test.ts.
// NOW is 12:00 on 17 Dec in India; leases end today.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const REFUND_NOTE =
  ' Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back.';

// Money received through the API, so it has a receipt number. Returns the payment's id.
async function pay(s: SettlementLease, invoiceId: string, amountPaise: number): Promise<string> {
  const res = await api(s.owner).post(`/invoices/${invoiceId}/payments`, {
    method: 'CASH',
    amountPaise,
    paidOn: TODAY,
    payerTenantId: s.priya,
    requestId: randomUUID(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment.id;
}

const reverse = (s: SettlementLease, paymentId: string) =>
  api(s.owner).post(`/payments/${paymentId}/reverse`, { reason: 'Recorded ₹60,000, got ₹50,000' });

// A lease whose deposit was paid through the API in `parts` (RCPT-2026-000001, …), then ended.
async function collectedThenEnded(
  parts: number[],
  scenario: { decemberPaid?: boolean } = {},
): Promise<SettlementLease & { receipts: string[] }> {
  const s = await settlementLease({ depositPaid: 0, ...scenario });
  const receipts: string[] = [];
  for (const amountPaise of parts) {
    receipts.push(await pay(s, s.depositInvoice!, amountPaise));
  }
  await s.end();
  return { ...s, receipts };
}

async function depositRowsOf(paymentId: string) {
  const rows = await prisma.depositTransaction.findMany({
    where: { paymentId },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => [row.type, row.amountPaise]);
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

async function paymentActions(s: SettlementLease, invoiceId: string) {
  const res = await api(s.owner).get(`/invoices/${invoiceId}`);
  expect(res.status).toBe(200);
  return res.body.invoice.payments.map((p: { allowedActions: string[] }) => p.allowedActions);
}

describe('a wrong deposit payment, found while the deposit is being settled', () => {
  it('is reversed: the deposit invoice closes instead of being owed; the real money goes on rent', async () => {
    const s = await collectedThenEnded([DEPOSIT]);
    const [receipt] = s.receipts;
    expect(await paymentActions(s, s.depositInvoice!)).toEqual([['REVERSE']]);

    const res = await reverse(s, receipt!);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Nobody collects a deposit once the lease has ended, so it isn't owed again.
    expect(await stateOf(s.depositInvoice!)).toEqual(['CLOSED', 0]);
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: s.depositInvoice! } });
    expect(invoice.closedAt).not.toBeNull();
    expect(await depositRowsOf(receipt!)).toEqual([
      ['COLLECTION', DEPOSIT],
      ['REVERSAL', -DEPOSIT],
    ]);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 0]);
    expect(await paymentActions(s, s.depositInvoice!)).toEqual([[]]);

    // What really arrived, on December (already paid): all of it becomes credit, swept in.
    await pay(s, s.december, 5_000_000);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 5_000_000]);
    expect(await creditOn(s.leaseId)).toBe(0);
    expect((await s.screen()).settlement).toMatchObject({ refundDuePaise: 5_000_000 });
    await expectLedgerConsistent(s.leaseId);
  });

  it('DEPOSIT_SPENT after a refund that really went out: it is kept, and the excess is charged back', async () => {
    // ₹60,000 recorded, ₹50,000 received. December (₹17,000) deducted, ₹43,000 refunded:
    // ₹10,000 more than the tenants were owed.
    const s = await collectedThenEnded([DEPOSIT], { decemberPaid: false });
    await s.deduct(s.december, DECEMBER);
    expect((await s.refund(DEPOSIT - DECEMBER)).status).toBe(201);

    const res = await reverse(s, s.receipts[0]!);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DEPOSIT_SPENT',
      message: `₹60,000 of what RCPT-2026-000001 put into the deposit has left it. First reverse: refund RFD-2026-000001 (₹43,000), ₹17,000 deducted for ${invoiceNumber(912)}.${REFUND_NOTE}`,
    });
    expect(await stateOf(s.depositInvoice!)).toEqual(['PAID', DEPOSIT]);
    expect(await depositRowsOf(s.receipts[0]!)).toEqual([['COLLECTION', DEPOSIT]]);

    // The refund stays on record; what the tenants owe back is a charge, and settling works.
    const owed = await s.charge(
      1_000_000,
      'Deposit refunded in excess: ₹60,000 recorded, ₹50,000 received',
    );
    const settled = await s.settle();
    expect(settled.status).toBe(200);
    expect(settled.body.warnings).toEqual([
      {
        code: 'UNPAID_INVOICES',
        message:
          "The tenants still owe ₹10,000 on INV-2026-000001. They can't be archived until it's paid.",
      },
    ]);
    expect(await stateOf(owed)).toEqual(['ISSUED', 0]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('DEPOSIT_SPENT names only enough, newest first, and never what was already undone', async () => {
    // Two deposit payments, so only part of what left has to come back.
    const s = await collectedThenEnded([3_000_000, 3_000_000], { decemberPaid: false });
    const repairs = await s.charge(200_000);
    await s.deduct(repairs, 200_000); // oldest: not needed to cover the gap
    expect((await s.refund(3_300_000)).status).toBe(201); // RFD-2026-000001
    await s.deduct(s.december, DECEMBER); // undone and done again: only the second counts
    const undone = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: s.december, method: 'DEPOSIT_ADJUSTMENT' },
    });
    expect((await reverse(s, undone.id)).status).toBe(200);
    await s.deduct(s.december, DECEMBER);
    const bounced = await s.refund(300_000); // RFD-2026-000002, newest, then undone
    expect(bounced.status).toBe(201);
    expect((await s.reverseRefund(bounced.body.refundId)).status).toBe(200);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 800_000]);

    const res = await reverse(s, s.receipts[1]!);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DEPOSIT_SPENT',
      message: `₹22,000 of what RCPT-2026-000002 put into the deposit has left it. First reverse: ₹17,000 deducted for ${invoiceNumber(912)}, refund RFD-2026-000001 (₹33,000).${REFUND_NOTE}`,
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('a smaller wrong payment the deposit still holds is reversed alone', async () => {
    const s = await collectedThenEnded([5_000_000, 1_000_000], { decemberPaid: false });
    await s.deduct(s.december, DECEMBER); // ₹43,000 left: enough for ₹10,000
    const res = await reverse(s, s.receipts[1]!);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stateOf(s.depositInvoice!)).toEqual(['CLOSED', 5_000_000]);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 3_300_000]);
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('once the deposit is SETTLED', () => {
  it('refuses both corrections, saying the settlement is final', async () => {
    const s = await collectedThenEnded([DEPOSIT]);
    const overpaid = await pay(s, s.december, 400_000); // all credit, swept in at once
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 400_000]);
    expect((await s.refund(DEPOSIT + 400_000)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);

    const collection = await reverse(s, s.receipts[0]!);
    expect(collection.status).toBe(409);
    expect(collection.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "This lease's deposit is SETTLED, so money collected for it can't be reversed: the settlement is final.",
    });
    const swept = await reverse(s, overpaid);
    expect(swept.status).toBe(409);
    expect(swept.body.error).toEqual({
      code: 'CREDIT_SPENT',
      message:
        "₹4,000 of the credit from RCPT-2026-000002 was moved into the deposit, which is SETTLED, so this payment can't be reversed: the settlement is final.",
    });
    // The payment list stops offering it for the deposit payment, whose deposit it can see.
    expect(await paymentActions(s, s.depositInvoice!)).toEqual([[]]);
    expect(await depositOf(s.leaseId)).toEqual(['SETTLED', 0]);
    expect(await prisma.depositTransaction.count({ where: { type: 'REVERSAL' } })).toBe(0);
    await expectLedgerConsistent(s.leaseId);
  });
});
