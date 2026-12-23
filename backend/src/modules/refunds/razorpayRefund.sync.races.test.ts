import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import type { GatewayRefund } from '../../lib/razorpay.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { creditRefund, razorpayRefundOf } from '../../test/razorpayRefundHelpers.js';
import { reconcileRazorpayRefunds } from './razorpayRefund.reconcile.js';

// Race R-rsend2 (piece 38b): the poll and the Owner's check reach one REQUESTED refund together.
// Both look, both see nothing at Razorpay, and both send. Looking first can't stop that; the
// idempotency key does: one refund at Razorpay, finished once.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('R-rsend2: two lookups find nothing and both send: one refund at Razorpay, finished once', async () => {
  const { s, id } = await creditRefund();
  await prisma.razorpayRefund.update({
    where: { id },
    data: { requestedAt: new Date(NOW.getTime() - 5 * 60_000) },
  });

  // Each lookup reads Razorpay's list, then waits for the other: both have looked before
  // either sends.
  const list = fakeRazorpay.fetchPaymentRefunds.bind(fakeRazorpay);
  let release!: () => void;
  const bothLooked = new Promise<void>((resolve) => (release = resolve));
  let looked = 0;
  vi.spyOn(fakeRazorpay, 'fetchPaymentRefunds').mockImplementation(
    async (paymentId: string): Promise<GatewayRefund[]> => {
      const listed = await list(paymentId);
      looked += 1;
      if (looked === 2) release();
      await bothLooked;
      return listed;
    },
  );

  const [run, res] = await Promise.all([
    reconcileRazorpayRefunds(NOW),
    api(s.owner).post(`/razorpay-refunds/${id}/check`, {}),
  ]);

  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ problem: null, razorpayRefund: { state: 'PROCESSED' } });
  expect(run).toMatchObject({ checked: 1, noAnswer: 0, rateLimited: 0, errors: 0, conflicts: 0 });
  expect(run.processed + run.unchanged).toBe(1);
  expect(fakeRazorpay.refundRequests).toEqual([id, id]); // both sent, with the same key
  expect(fakeRazorpay.refunds).toHaveLength(1); // and Razorpay made one refund
  expect(await razorpayRefundOf(id)).toMatchObject({
    state: 'PROCESSED',
    razorpayRefundId: fakeRazorpay.refunds[0]!.id,
  });
  const audits = await prisma.auditLog.findMany({ where: { action: 'RAZORPAY_REFUND_PROCESSED' } });
  expect(audits).toHaveLength(1);
  await expectLedgerConsistent(s.leaseId);
});
