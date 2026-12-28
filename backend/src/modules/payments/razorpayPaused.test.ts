import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError, GatewayPausedError } from '../../lib/AppError.js';
import type { CircuitBreaker } from '../../lib/circuitBreaker.js';
import { prisma } from '../../lib/prisma.js';
import { razorpayBreaker } from '../../lib/razorpayBreaker.js';
import { redis } from '../../lib/redis.js';
import { settlementLease } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addOnlineOrder, moneyRows } from '../../test/onlinePaymentHelpers.js';
import { mePost, portalWorld, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { depositRefund, onlineLease, razorpayRefundOf } from '../../test/razorpayRefundHelpers.js';
import { freshOwner } from '../../test/analyticsHelpers.js';
import {
  newRefundPollState,
  reconcileRazorpayRefunds,
  refundPollProblem,
} from '../refunds/razorpayRefund.reconcile.js';
import { paymentPollProblem, reconcilePending, recheckFailed } from './payments.reconcile.js';

// While the circuit breaker for Razorpay is open (piece 81), nobody asks Razorpay. So nothing may
// be decided about anybody's money, and everything must go on by itself afterwards.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../../lib/razorpayBreaker.js', () => ({
  razorpayBreaker: { pausedForSeconds: vi.fn(() => null), run: vi.fn() } satisfies CircuitBreaker,
}));

const NOW = new Date('2026-12-17T06:30:00.000Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const paused = () => new GatewayPausedError(25);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fakeRazorpay.reset();
  vi.mocked(razorpayBreaker.pausedForSeconds).mockReturnValue(null);
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.useRealTimers();
});

const statusOf = async (id: string) =>
  (await prisma.payment.findUniqueOrThrow({ where: { id } })).status;

describe('the payment poll', () => {
  async function threeOld() {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const add = (ageMinutes: number) => addOnlineOrder(invoiceId, 100_000, { ageMinutes });
    return { s, orders: [await add(600), await add(300), await add(61)] };
  }

  it('gives up on no payment, however old, and stops asking', async () => {
    const { s, orders } = await threeOld();
    const before = await moneyRows();
    fakeRazorpay.failNext(paused());
    const run = await reconcilePending(NOW);
    expect(run).toMatchObject({ checked: 3, released: 0, noAnswer: 3, rateLimited: 0, errors: 0 });
    expect(paymentPollProblem(run)).toBeNull();
    expect(fakeRazorpay.asked).toHaveLength(1);
    expect(await moneyRows()).toEqual(before);

    // Razorpay is back. One of them had been paid all along.
    fakeRazorpay.addPayment(orders[0]!.orderId);
    expect(await reconcilePending(NOW)).toMatchObject({ applied: 1, released: 2, noAnswer: 0 });
    expect(await Promise.all(orders.map(({ id }) => statusOf(id)))).toEqual([
      'SUCCEEDED',
      'FAILED',
      'FAILED',
    ]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('still gives up after 60 minutes when Razorpay was really asked and stayed silent', async () => {
    const { orders } = await threeOld();
    fakeRazorpay.failNext(new GatewayError());
    await reconcilePending(NOW);
    expect(await statusOf(orders[0]!.id)).toBe('FAILED');
  });

  it('a payment given up on earlier is looked at again another day', async () => {
    const { orders } = await threeOld();
    await reconcilePending(NOW);
    fakeRazorpay.addPayment(orders[1]!.orderId); // it was paid after all
    fakeRazorpay.failNext(paused());
    expect(await recheckFailed(NOW)).toMatchObject({ checked: 3, noAnswer: 3, applied: 0 });
    expect(await statusOf(orders[1]!.id)).toBe('FAILED');
    expect(await recheckFailed(NOW)).toMatchObject({ applied: 1 });
    expect(await statusOf(orders[1]!.id)).toBe('SUCCEEDED');
  });
});

describe('refunds', () => {
  it('asked for now: recorded, not sent, and the poll sends it once by itself', async () => {
    const s = await onlineLease();
    await s.end();
    const { id: depositId } = await prisma.deposit.findFirstOrThrow();
    fakeRazorpay.failNext(paused());
    const res = await api(await freshOwner()).post(`/deposits/${depositId}/refunds`, {
      amountPaise: 1_000_000,
      method: 'RAZORPAY',
      sourcePaymentId: s.sourceId,
      requestId: randomUUID(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.warnings).toMatchObject([{ code: 'RAZORPAY_NO_ANSWER' }]);
    const { id } = await prisma.razorpayRefund.findFirstOrThrow();
    expect((await razorpayRefundOf(id)).state).toBe('REQUESTED');
    expect(fakeRazorpay.refunds).toEqual([]);

    expect(await reconcileRazorpayRefunds(later(5))).toMatchObject({ processed: 1 });
    expect(await reconcileRazorpayRefunds(later(20))).toMatchObject({ checked: 0 });
    expect(fakeRazorpay.refunds).toMatchObject([{ ourRefundId: id, amountPaise: 1_000_000 }]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('the poll undoes nothing, does not back off, and goes on at the next run', async () => {
    const { s, id } = await depositRefund();
    const before = await moneyRows();
    const state = newRefundPollState();
    fakeRazorpay.failNext(paused());
    const run = await reconcileRazorpayRefunds(later(15), state);
    expect(run).toMatchObject({ checked: 1, failed: 0, noAnswer: 1, rateLimited: 0 });
    expect(run.pausedUntil).toBeNull();
    expect(state).toMatchObject({ pausedUntil: null, streak: 0 });
    expect(refundPollProblem(run)).toBeNull();
    expect((await razorpayRefundOf(id)).state).toBe('REQUESTED');
    expect(await moneyRows()).toEqual(before);
    expect(await reconcileRazorpayRefunds(later(16), state)).toMatchObject({ processed: 1 });
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('a tenant who wants to pay', () => {
  const RENT = 3_100_000;
  const setUp = async () => {
    const world = await portalWorld();
    const token = await tokenOf(world.priya);
    const invoiceId = await addInvoice(world.home, 901, { totalPaise: RENT });
    const pay = () => mePost(token, `/invoices/${invoiceId}/pay`, { amountPaise: RENT });
    return { world, token, invoiceId, pay };
  };
  const tries = () => redis.keys('*:rl:*');

  it('is told so before the try is counted, and that nothing was charged', async () => {
    const { pay } = await setUp();
    vi.mocked(razorpayBreaker.pausedForSeconds).mockReturnValue(25);
    for (let i = 0; i < 15; i += 1) {
      const res = await pay(); // more than the 10 tries they have
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('25');
      expect(res.body.error).toEqual({
        code: 'GATEWAY_BUSY',
        message:
          "Razorpay isn't answering right now. You haven't been charged. Try again in a minute.",
      });
    }
    expect(await tries()).toEqual([]);
    expect(await prisma.payment.count()).toBe(0);

    vi.mocked(razorpayBreaker.pausedForSeconds).mockReturnValue(null);
    expect((await pay()).status).toBe(201);
  });

  it('is not told "not charged" when an earlier payment of theirs may have gone through', async () => {
    const { world, invoiceId, pay } = await setUp();
    const earlier = await addOnlineOrder(invoiceId, 500_000, { ageMinutes: 5, payer: world.priya });
    vi.mocked(razorpayBreaker.pausedForSeconds).mockReturnValue(25);
    const early = await pay();
    vi.mocked(razorpayBreaker.pausedForSeconds).mockReturnValue(null);
    fakeRazorpay.failNext(paused()); // it opened a moment later
    for (const res of [early, await pay()]) {
      expect(res.status).toBe(503);
      expect(res.body.error.message).toBe(
        "Razorpay isn't answering right now, so we can't tell whether your earlier payment of ₹5,000 went through. Try again in a minute.",
      );
    }
    expect(await statusOf(earlier.id)).toBe('PENDING');
  });

  it('it opens between the check and the order: 503 as well, and no payment', async () => {
    const { pay } = await setUp();
    fakeRazorpay.failNext(paused());
    const res = await pay();
    expect(res.status).toBe(503);
    expect(res.body.error.message).toContain("You haven't been charged.");
    expect(await prisma.payment.count()).toBe(0);
  });
});

it("the Owner's check says to wait, and changes nothing", async () => {
  const s = await settlementLease();
  const invoiceId = await addInvoice(s.leaseId, 921);
  const { id } = await addOnlineOrder(invoiceId, 100_000, { ageMinutes: 90 });
  fakeRazorpay.failNext(paused());
  const res = await api(await freshOwner()).post(`/payments/${id}/check`, {});
  expect(res.status).toBe(503);
  expect(res.headers['retry-after']).toBe('25');
  expect(res.body.error.code).toBe('GATEWAY_BUSY');
  expect(await statusOf(id)).toBe('PENDING');
});
