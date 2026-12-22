import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, creditOn, stateOf } from '../../test/depositHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { moneyRows } from '../../test/onlinePaymentHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import {
  captureProblemRefund,
  finish,
  onlineLease,
  razorpayRefundOf,
  throughRazorpay,
} from '../../test/razorpayRefundHelpers.js';

// Piece 38a: what Razorpay's answer about a refund does to our books (ARCHITECTURE §5 "Refunds
// through Razorpay"). The refund is already written when Razorpay is asked; "processed" records
// it, "failed" undoes it. NOW is 12:00 on 17 Dec in India; leases end today.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const REASON = 'Your account does not have enough balance to carry out the refund operation.';
const failed = (razorpayRefundId: string | null = null, reason = REASON) =>
  ({ status: 'failed', razorpayRefundId, reason }) as const;

async function depositOf(leaseId: string) {
  return prisma.deposit.findUniqueOrThrow({
    where: { leaseId },
    include: { transactions: { orderBy: { id: 'asc' } } },
  });
}

async function creditRows(leaseId: string) {
  return prisma.creditTransaction.findMany({ where: { leaseId }, orderBy: { id: 'asc' } });
}

async function auditsOf(action: string) {
  return prisma.auditLog.findMany({ where: { action: action as never }, orderBy: { id: 'asc' } });
}

async function listedToRefund(
  owner: string,
): Promise<{ id: string; creditBalancePaise: number }[]> {
  const res = await api(owner).get('/leases?creditToRefund=true');
  expect(res.status).toBe(200);
  return res.body.items;
}

// A lease whose deposit is being settled, with ₹10,000 of it refunded through Priya's online
// December payment.
async function depositRefund() {
  const s = await onlineLease();
  await s.end();
  const res = await s.refund(1_000_000);
  const id = await throughRazorpay('DEPOSIT', res, s.sourceId);
  return { s, id, ledgerId: res.body.refundId as string };
}

// A settled lease with ₹3,000 of late credit, all of it refunded through Razorpay.
async function creditRefund() {
  const s = await onlineLease();
  await s.end();
  expect((await s.refund(DEPOSIT)).status).toBe(201);
  expect((await s.settle()).status).toBe(200);
  await s.creditNote(s.november, 300_000);
  const res = await s.refundCredit(300_000);
  const id = await throughRazorpay('CREDIT', res, s.sourceId);
  return { s, id, ledgerId: res.body.refundId as string };
}

describe('pending and processed', () => {
  it('pending keeps Razorpay`s id and changes no money; processed records the day', async () => {
    const { s, id } = await depositRefund();
    const before = await moneyRows();
    expect(await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_A' })).toEqual({
      outcome: 'PENDING',
    });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'PENDING',
      razorpayRefundId: 'rfnd_A',
      processedAt: null,
    });
    expect(await moneyRows()).toEqual(before);
    expect(await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_A' })).toEqual({
      outcome: 'UNCHANGED',
    });

    expect(await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_A' })).toEqual({
      outcome: 'PROCESSED',
    });
    const done = await razorpayRefundOf(id);
    expect(done).toMatchObject({ state: 'PROCESSED', failedAt: null });
    expect(done.processedAt).toEqual(new Date());
    const deposit = await depositOf(s.leaseId);
    expect(deposit.balancePaise).toBe(DEPOSIT - 1_000_000); // the books had it already
    expect(await auditsOf('RAZORPAY_REFUND_PROCESSED')).toMatchObject([
      {
        actorType: 'SYSTEM',
        entityType: 'DEPOSIT',
        entityId: deposit.id,
        before: { state: 'PENDING' },
        after: {
          state: 'PROCESSED',
          razorpayRefundRowId: id,
          razorpayRefundId: 'rfnd_A',
          amountPaise: 1_000_000,
          number: 'RFD-2026-000001',
          captureProblemResolved: false,
        },
      },
    ]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('each report counts once, whichever path brings it, and never goes back', async () => {
    const { id } = await creditRefund();
    expect(await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_B' })).toEqual({
      outcome: 'PROCESSED', // straight from REQUESTED: Razorpay can answer "processed" at once
    });
    const before = await moneyRows();
    for (const status of ['processed', 'pending'] as const) {
      expect(await finish(id, { status, razorpayRefundId: 'rfnd_B' })).toEqual({
        outcome: 'UNCHANGED',
      });
    }
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'PROCESSED' });
    expect(await auditsOf('RAZORPAY_REFUND_PROCESSED')).toMatchObject([
      { entityType: 'LEASE', after: { number: 'RFD-2026-000002' } },
    ]);
  });
});

describe('failed', () => {
  it('a deposit refund, while the deposit is being settled: back into the deposit', async () => {
    const { s, id, ledgerId } = await depositRefund();
    expect(await finish(id, failed())).toEqual({ outcome: 'FAILED' });

    const deposit = await depositOf(s.leaseId);
    expect(deposit).toMatchObject({ status: 'IN_SETTLEMENT', balancePaise: DEPOSIT });
    expect(deposit.transactions.at(-1)).toMatchObject({
      type: 'REFUND_REVERSAL',
      amountPaise: 1_000_000,
      reversesId: ledgerId,
      reason: `Razorpay couldn't send it: ${REASON}`,
    });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'FAILED',
      razorpayRefundId: null, // refused when asked: Razorpay never made one
      failureReason: REASON,
      failedAt: new Date(),
      processedAt: null,
      returnCreditTransactionId: null,
    });
    expect(await creditOn(s.leaseId)).toBe(0);
    expect(await auditsOf('RAZORPAY_REFUND_FAILED')).toMatchObject([
      {
        entityType: 'DEPOSIT',
        entityId: deposit.id,
        reason: REASON,
        before: { state: 'REQUESTED' },
        after: {
          state: 'FAILED',
          amountPaise: 1_000_000,
          number: 'RFD-2026-000001',
          undone: { kind: 'DEPOSIT', refundReversal: { amountPaise: 1_000_000 } },
          creditApplied: [],
        },
      },
    ]);
    await expectLedgerConsistent(s.leaseId);
    // The Owner can try again: a new refund, with a new number.
    expect((await s.refund(DEPOSIT)).body).toMatchObject({ created: true });
  });

  it('a credit refund: credit again, and it pays what the lease owes now', async () => {
    const { s, id, ledgerId } = await creditRefund();
    const charge = await s.charge(100_000); // raised after the refund, so unpaid
    expect(await stateOf(charge)).toEqual(['ISSUED', 0]);

    expect(await finish(id, failed('rfnd_C', 'The beneficiary account is closed'))).toEqual({
      outcome: 'FAILED',
    });
    const rows = await creditRows(s.leaseId);
    expect(rows.find((row) => row.type === 'REFUND_REVERSAL')).toMatchObject({
      amountPaise: 300_000,
      reversesId: ledgerId,
      reason: "Razorpay couldn't send it: The beneficiary account is closed",
    });
    expect(await stateOf(charge)).toEqual(['PAID', 100_000]);
    expect(await creditOn(s.leaseId)).toBe(200_000);
    expect(await listedToRefund(s.owner)).toMatchObject([
      { id: s.leaseId, creditBalancePaise: 200_000 },
    ]);
    const [audit] = await auditsOf('RAZORPAY_REFUND_FAILED');
    expect(audit).toMatchObject({
      entityType: 'LEASE',
      entityId: s.leaseId,
      after: {
        razorpayRefundId: 'rfnd_C',
        undone: { kind: 'CREDIT', type: 'REFUND_REVERSAL' },
        creditApplied: [{ invoiceId: charge, amountPaise: 100_000 }],
      },
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('reported twice, or by two paths: undone once', async () => {
    const { s, id } = await depositRefund();
    expect(await finish(id, failed())).toEqual({ outcome: 'FAILED' });
    const before = await moneyRows();
    expect(await finish(id, failed())).toEqual({ outcome: 'UNCHANGED' });
    expect(await finish(id, failed('rfnd_late'))).toEqual({ outcome: 'UNCHANGED' });
    expect(await moneyRows()).toEqual(before);
    await expectLedgerConsistent(s.leaseId);
  });
});

// User change 2 (2026-12-22): Razorpay can report "failed" after "processed" (its final
// "Reversed"). The money is back in our Razorpay balance, so it's the tenants' again, but it
// never goes back into a finished settlement.
describe('failed after processed', () => {
  it('the deposit was SETTLED meanwhile: lease credit (REFUND_RETURN), listed to refund', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_D' });
    expect((await s.refund(DEPOSIT - 1_000_000)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    const depositBefore = await depositOf(s.leaseId);

    expect(await finish(id, failed('rfnd_D', 'Refund reversed by the bank'))).toEqual({
      outcome: 'FAILED',
    });
    expect(await depositOf(s.leaseId)).toEqual(depositBefore); // SETTLED, ₹0, its rows as they were
    const returned = (await creditRows(s.leaseId)).find((row) => row.type === 'REFUND_RETURN');
    expect(returned).toMatchObject({
      amountPaise: 1_000_000,
      reason:
        "Razorpay couldn't send it: Refund reversed by the bank The deposit was settled meanwhile, so the money is credit on the lease.",
    });
    const row = await razorpayRefundOf(id);
    expect(row).toMatchObject({ state: 'FAILED', returnCreditTransactionId: returned!.id });
    expect(row.processedAt).not.toBeNull(); // when Razorpay said it was sent, kept
    expect(await creditOn(s.leaseId)).toBe(1_000_000);
    expect(await listedToRefund(s.owner)).toMatchObject([
      { id: s.leaseId, creditBalancePaise: 1_000_000 },
    ]);
    expect(await auditsOf('RAZORPAY_REFUND_FAILED')).toMatchObject([
      {
        entityType: 'DEPOSIT',
        before: { state: 'PROCESSED' },
        after: { undone: { kind: 'CREDIT', type: 'REFUND_RETURN' } },
      },
    ]);
    await expectLedgerConsistent(s.leaseId);
    // And the Owner refunds it from there, by hand or (38c) through Razorpay again.
    expect((await s.refundCredit(1_000_000)).status).toBe(201);
    expect(await listedToRefund(s.owner)).toEqual([]);
  });

  it('the payee was archived meanwhile: credit again all the same, listed to refund', async () => {
    const { s, id } = await creditRefund();
    await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_E' });
    expect((await api(s.owner).post(`/tenants/${s.priya}/archive`, {})).status).toBe(200);

    // The Owner's own reversal would be refused here (27c); Razorpay's failure can't be.
    expect(await finish(id, failed('rfnd_E', 'Refund reversed by the bank'))).toEqual({
      outcome: 'FAILED',
    });
    expect(await creditOn(s.leaseId)).toBe(300_000);
    expect(await listedToRefund(s.owner)).toMatchObject([
      { id: s.leaseId, creditBalancePaise: 300_000 },
    ]);
    const priya = await prisma.tenant.findUniqueOrThrow({ where: { id: s.priya } });
    expect(priya.archivedAt).not.toBeNull(); // still archived; 27c refunds to an archived member
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('reports that can`t be true', () => {
  it('processed after it failed: a conflict for somebody to look at, nothing written', async () => {
    const { id } = await depositRefund();
    await finish(id, failed('rfnd_F'));
    const before = await moneyRows();
    expect(await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_F' })).toEqual({
      outcome: 'CONFLICT',
      problem:
        'Razorpay reports rfnd_F processed, but it had failed and was undone in our books. Check it in the Razorpay dashboard.',
    });
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'FAILED' });
  });

  it('another rfnd_… id than the one we have: a conflict, whatever the status', async () => {
    const { id } = await depositRefund();
    await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_G' });
    const before = await moneyRows();
    for (const report of [
      { status: 'processed', razorpayRefundId: 'rfnd_other' },
      failed('rfnd_other'),
    ] as const) {
      expect(await finish(id, report)).toEqual({
        outcome: 'CONFLICT',
        problem: `Razorpay reports rfnd_other for refund ${id}, which is rfnd_G.`,
      });
    }
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'PENDING' });
  });
});

describe('a capture problem`s refund', () => {
  async function problemRefund() {
    const s = await onlineLease();
    const charge = await s.charge(500_000);
    return { s, charge, ...(await captureProblemRefund(charge, 500_000)) };
  }

  it('processed: the problem is resolved, with Razorpay`s id, and no ledger moves', async () => {
    const { s, charge, paymentId, refundId } = await problemRefund();
    const before = await moneyRows();
    expect(await finish(refundId, { status: 'processed', razorpayRefundId: 'rfnd_H' })).toEqual({
      outcome: 'PROCESSED',
    });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      status: 'FAILED',
      captureResolvedAt: new Date(),
      captureResolutionNote: 'Refunded through Razorpay (rfnd_H).',
    });
    const after = await moneyRows();
    for (const key of ['invoices', 'leases', 'deposits', 'depositRows', 'creditRows'] as const) {
      expect(after[key], key).toEqual(before[key]);
    }
    expect(await stateOf(charge)).toEqual(['ISSUED', 0]);
    expect(await auditsOf('RAZORPAY_REFUND_PROCESSED')).toMatchObject([
      {
        entityType: 'PAYMENT',
        entityId: paymentId,
        after: { number: null, amountPaise: 400_000, captureProblemResolved: true },
      },
    ]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('pending or failed: the problem stays open, and nothing is undone', async () => {
    const { paymentId, refundId } = await problemRefund();
    const before = await moneyRows();
    await finish(refundId, { status: 'pending', razorpayRefundId: 'rfnd_I' });
    expect(await finish(refundId, failed('rfnd_I'))).toEqual({ outcome: 'FAILED' });
    const after = await moneyRows();
    for (const key of ['payments', 'depositRows', 'creditRows', 'leases'] as const) {
      expect(after[key], key).toEqual(before[key]);
    }
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      captureResolvedAt: null,
    });
    expect(await auditsOf('RAZORPAY_REFUND_FAILED')).toMatchObject([
      { entityType: 'PAYMENT', after: { undone: { kind: 'NOTHING' }, creditApplied: [] } },
    ]);
  });

  it('failed after it resolved the problem: logged for the Owner, the resolution stands', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { paymentId, refundId } = await problemRefund();
    await finish(refundId, { status: 'processed', razorpayRefundId: 'rfnd_J' });
    expect(await finish(refundId, failed('rfnd_J'))).toEqual({ outcome: 'FAILED' });
    expect(error).toHaveBeenCalledWith(
      'A capture-problem refund failed after it resolved the problem',
      { paymentId, razorpayRefundId: 'rfnd_J' },
    );
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      captureResolutionNote: 'Refunded through Razorpay (rfnd_J).',
    });
  });

  it('already resolved by hand: processed doesn`t overwrite the Owner`s note', async () => {
    const { s, paymentId, refundId } = await problemRefund();
    const note = 'Checked in the dashboard: refunded there';
    const res = await api(s.owner).post(`/payments/${paymentId}/resolve-capture-problem`, { note });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await finish(refundId, { status: 'processed', razorpayRefundId: 'rfnd_K' });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      captureResolutionNote: note,
    });
    expect(await auditsOf('RAZORPAY_REFUND_PROCESSED')).toMatchObject([
      { after: { captureProblemResolved: false } },
    ]);
  });
});
