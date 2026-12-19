import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import type { GatewayPayment } from '../../lib/razorpay.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import {
  addOnlineOrder,
  capture,
  fail,
  moneyRows,
  payIdOf,
  SYSTEM,
} from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { recheckFailed } from './payments.reconcile.js';
import { syncOrder, verdictFor, type ReleaseAfter } from './payments.sync.js';

// Piece 34b: asking Razorpay what happened to a payment. ₹10,000 invoices. NOW is 12:00 on
// 10 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = new Date('2026-12-10T06:30:00.000Z');
const BANK_HAS_IT =
  "The bank approved this payment, but Razorpay hadn't collected the money after 60 minutes.";
const NO_ANSWER = "Razorpay couldn't tell us within 60 minutes whether this was paid.";

let owner: string;
let leaseId: string;
let invoiceId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
  invoiceId = await addInvoice(leaseId, 901);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sync(id: string, releaseAfterMinutes: ReleaseAfter = 30) {
  return syncOrder(id, { now: NOW, releaseAfterMinutes, actor: SYSTEM });
}

async function payment(id: string) {
  return prisma.payment.findUniqueOrThrow({ where: { id } });
}

// ── The decision, without a database ──

describe('verdictFor', () => {
  const attempt = (
    status: GatewayPayment['status'],
    change: Partial<GatewayPayment> = {},
  ): GatewayPayment => ({
    id: 'pay_1',
    orderId: 'order_1',
    status,
    amountPaise: 100,
    currency: 'INR',
    createdAt: NOW,
    errorDescription: null,
    ...change,
  });
  const declined = attempt('failed', { errorDescription: 'Card declined' });
  const NOTHING = { action: 'RELEASE', reason: 'No payment was made.' };
  const replaced = (reason: string) => ({ action: 'RELEASE', reason, failureReason: reason });
  const WAIT = { action: 'WAIT' };

  it.each([
    // attempts, age, releaseAfter, verdict
    ['nothing, 29 minutes', [], 29, 30, WAIT],
    ['nothing, 30 minutes', [], 30, 30, NOTHING],
    ['nothing, the Owner asks at once', [], 0, 0, NOTHING],
    ['started, never finished', [attempt('created')], 30, 30, NOTHING],
    ['declined, 29 minutes', [declined], 29, 30, WAIT],
    ['declined', [declined], 30, 30, { ...NOTHING, failureReason: 'Card declined' }],
    [
      'refunded',
      [declined, attempt('refunded')],
      30,
      30,
      replaced('Razorpay refunded this payment.'),
    ],
    ['authorised, 59 minutes', [declined, attempt('authorized')], 59, 30, WAIT],
    ['authorised, the Owner asks', [attempt('authorized')], 59, 0, WAIT],
    ['authorised, 60 minutes', [declined, attempt('authorized')], 60, 30, replaced(BANK_HAS_IT)],
    ['no answer, 59 minutes', null, 59, 0, WAIT],
    ['no answer, 60 minutes', null, 60, 30, replaced(NO_ANSWER)],
  ] as const)('%s', (_name, attempts, age, releaseAfter, verdict) => {
    expect(verdictFor(attempts && [...attempts], age, releaseAfter)).toEqual(verdict);
  });

  // Piece 35a: checkout goes on using the order, and verify knows it was paid.
  it.each([59, 60, 300])("'never' waits for everything at %i minutes, and still applies", (age) => {
    const captured = attempt('captured');
    for (const attempts of [[], [declined], [attempt('authorized')], [attempt('refunded')], null]) {
      expect(verdictFor(attempts, age, 'never')).toEqual(WAIT);
    }
    expect(verdictFor([captured], age, 'never')).toEqual({ action: 'APPLY', captures: [captured] });
  });

  it('any capture wins, however old the order or whatever else was tried', () => {
    const captured = attempt('captured', { id: 'pay_2' });
    for (const age of [0, 60, 10_000]) {
      expect(verdictFor([declined, attempt('authorized'), captured], age, 0)).toEqual({
        action: 'APPLY',
        captures: [captured],
      });
    }
  });

  it('gives the reason of the last attempt that has one, in whatever order they come', () => {
    const at = (minute: number, errorDescription: string | null) =>
      attempt('failed', { createdAt: new Date(NOW.getTime() + minute * 60_000), errorDescription });
    const attempts = [at(1, 'Wrong PIN'), at(3, null), at(2, 'Insufficient funds')];
    expect(verdictFor(attempts, 30, 30)).toMatchObject({ failureReason: 'Insufficient funds' });
  });
});

// ── Acting on it ──

describe('syncOrder', () => {
  it('applies a capture nobody told us about, as the webhook would; once', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 12 });
    fakeRazorpay.addPayment(orderId, { status: 'failed', errorDescription: 'Card declined' });
    const paid = fakeRazorpay.addPayment(orderId);

    expect(await sync(id)).toBe('APPLIED');
    expect(await payment(id)).toMatchObject({
      status: 'SUCCEEDED',
      razorpayPaymentId: paid.id,
      receiptNumber: 'RCPT-2026-000001',
      appliedPaise: 1_000_000,
      paidAt: paid.createdAt,
    });
    await expectLedgerConsistent(leaseId);

    const before = await moneyRows();
    expect(await sync(id)).toBe('UNCHANGED');
    expect(await moneyRows()).toEqual(before);
    expect(fakeRazorpay.asked).toEqual([orderId]); // paid already: nothing to ask
  });

  it('a payment we had given up on is applied as a late capture', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 90 });
    await fail(id);
    fakeRazorpay.addPayment(orderId);
    expect(await sync(id)).toBe('APPLIED');
    expect(await payment(id)).toMatchObject({ status: 'SUCCEEDED', failureReason: null });
  });

  it('releases a payment nobody made, and says why', async () => {
    const { id } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 30 });
    expect(await sync(id)).toBe('RELEASED');
    expect(await payment(id)).toMatchObject({
      status: 'FAILED',
      failureReason: 'No payment was made.',
    });
  });

  it('an older "card declined" gives way when the bank may still hand over the money', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 60 });
    await prisma.payment.update({ where: { id }, data: { failureReason: 'Card declined' } });
    fakeRazorpay.addPayment(orderId, { status: 'authorized' });
    expect(await sync(id)).toBe('RELEASED');
    expect(await payment(id)).toMatchObject({ status: 'FAILED', failureReason: BANK_HAS_IT });
  });

  it('leaves a FAILED payment alone while nothing is captured', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 600 });
    await fail(id, 'No payment was made.');
    for (const status of ['failed', 'authorized', 'refunded'] as const) {
      fakeRazorpay.addPayment(orderId, { status, errorDescription: status });
      const before = await moneyRows();
      expect(await sync(id)).toBe('UNCHANGED');
      expect(await moneyRows()).toEqual(before);
    }
  });

  it.each([
    ['Razorpay is down', new GatewayError()],
    ['our bug', new Error('HTTP 401')],
  ])('no usable answer (%s): an error below 60 minutes, released from 60', async (_name, err) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const young = await addOnlineOrder(invoiceId, 400_000, { ageMinutes: 59 });
    fakeRazorpay.failNext(err);
    await expect(sync(young.id, 0)).rejects.toBe(err);
    expect((await payment(young.id)).status).toBe('PENDING');
    expect(log).not.toHaveBeenCalled(); // the caller says what happened

    const old = await addOnlineOrder(invoiceId, 400_000, { ageMinutes: 60 });
    fakeRazorpay.failNext(err);
    expect(await sync(old.id)).toBe('RELEASED');
    expect(await payment(old.id)).toMatchObject({ status: 'FAILED', failureReason: NO_ANSWER });
    expect(log).toHaveBeenCalledWith(expect.any(String), {
      paymentId: old.id,
      error: err.message,
    });

    // Given up on already: nothing to release, so the caller hears about the error.
    fakeRazorpay.failNext(err);
    await expect(sync(old.id)).rejects.toBe(err);
  });

  it("'never': without an answer it throws at any age, and the payment stays", async () => {
    const err = new GatewayError();
    for (const ageMinutes of [59, 60, 300]) {
      const { id } = await addOnlineOrder(invoiceId, 300_000, { ageMinutes });
      fakeRazorpay.failNext(err);
      await expect(sync(id, 'never')).rejects.toBe(err);
      expect((await payment(id)).status).toBe('PENDING');
    }
  });

  it('a capture that lands while we are asking wins over our "nothing was paid"', async () => {
    const { id } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 45 });
    vi.spyOn(fakeRazorpay, 'fetchOrderPayments').mockImplementationOnce(async () => {
      expect((await capture(id)).outcome).toBe('APPLIED'); // the webhook, meanwhile
      return [];
    });
    expect(await sync(id)).toBe('UNCHANGED');
    expect((await payment(id)).status).toBe('SUCCEEDED');
    await expectLedgerConsistent(leaseId);
  });

  it('a second capture on the same order is logged, not applied; the first one counts', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id, orderId } = await addOnlineOrder(invoiceId, 400_000, { ageMinutes: 12 });
    const later = fakeRazorpay.addPayment(orderId);
    const first = fakeRazorpay.addPayment(orderId, { createdAt: new Date(NOW.getTime() - 60_000) });
    expect(await sync(id)).toBe('APPLIED');
    expect(await payment(id)).toMatchObject({ razorpayPaymentId: first.id });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('second payment'), {
      paymentId: id,
      razorpayPaymentId: later.id,
    });
    await expectLedgerConsistent(leaseId);
  });
});

// ── A capture that doesn't match is never applied (§3.3) ──

describe('a capture that doesn`t match, reported again and again', () => {
  it.each([
    ['amount', { amountPaise: 400_000 }, '₹4,000'],
    ['currency', { currency: 'USD' }, 'USD'],
    ['order', { orderId: 'order_other' }, 'order_other'],
  ])('%s: flagged once, then left alone by the daily re-check', async (_what, change, says) => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 500_000, { ageMinutes: 12 });
    const captured: GatewayPayment = {
      ...fakeRazorpay.addPayment(orderId),
      id: payIdOf(id),
      ...change,
    };
    // Through a spy, because the fake lists only an order's own payments.
    const fetch = vi.spyOn(fakeRazorpay, 'fetchOrderPayments').mockResolvedValue([captured]);

    expect(await sync(id)).toBe('MISMATCH');
    expect(await payment(id)).toMatchObject({
      status: 'FAILED',
      appliedPaise: 0,
      captureProblem: expect.stringContaining(says),
    });

    const before = await moneyRows();
    for (const run of [1, 2]) {
      expect(await recheckFailed(NOW)).toMatchObject({ checked: 1, mismatched: 1, applied: 0 });
      expect(fetch).toHaveBeenCalledTimes(1 + run); // really asked, not skipped
    }
    expect(await moneyRows()).toEqual(before);

    // Even if Razorpay now reports exactly what we asked for.
    fetch.mockResolvedValue([{ ...captured, orderId, amountPaise: 500_000, currency: 'INR' }]);
    expect(await recheckFailed(NOW)).toMatchObject({ mismatched: 1, applied: 0 });
    expect(await moneyRows()).toEqual(before);
  });

  it('also after the Owner recorded the money by hand and resolved it', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, 500_000, { ageMinutes: 12 });
    const captured = fakeRazorpay.addPayment(orderId, { amountPaise: 400_000 });
    expect(await sync(id)).toBe('MISMATCH');
    const resolved = await api(owner).post(`/payments/${id}/resolve-capture-problem`, {
      note: 'Recorded by hand',
    });
    expect(resolved.status).toBe(200);

    const before = await moneyRows();
    captured.amountPaise = 500_000; // the same object the fake hands out: it matches now
    expect(await recheckFailed(NOW)).toMatchObject({ checked: 1, mismatched: 1, applied: 0 });
    expect(fakeRazorpay.asked).toEqual([orderId, orderId]);
    expect(await moneyRows()).toEqual(before);
  });
});
