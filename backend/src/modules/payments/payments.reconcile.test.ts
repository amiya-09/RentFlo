import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayBusyError, GatewayError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { settledLease, settlementLease } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addOnlineOrder, fail, moneyRows } from '../../test/onlinePaymentHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { paymentPollProblem, reconcilePending, recheckFailed } from './payments.reconcile.js';

// Piece 34b: the two payment jobs, called as the worker calls them. NOW is 12:00 on 17 Dec in
// India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');
const DAY = 24 * 60; // minutes
const NOTHING = {
  checked: 0,
  applied: 0,
  mismatched: 0,
  released: 0,
  unchanged: 0,
  noAnswer: 0,
  rateLimited: 0,
  errors: 0,
};

let log: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;
let warns: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function statusOf(id: string) {
  return (await prisma.payment.findUniqueOrThrow({ where: { id } })).status;
}

describe('reconcilePending', () => {
  it('asks about payments older than 10 minutes, oldest first, and settles each', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const add = (ageMinutes: number) => addOnlineOrder(invoiceId, 100_000, { ageMinutes });
    const young = await add(10);
    const waiting = await add(11);
    const paid = await add(20);
    const empty = await add(30);
    const given = await add(40);
    await fail(given.id); // the daily job's
    fakeRazorpay.addPayment(paid.orderId);

    expect(await reconcilePending(NOW)).toEqual({
      ...NOTHING,
      checked: 3,
      applied: 1,
      released: 1,
      unchanged: 1,
    });
    expect(fakeRazorpay.asked).toEqual([empty.orderId, paid.orderId, waiting.orderId]);
    expect(await statusOf(young.id)).toBe('PENDING');
    expect(await statusOf(waiting.id)).toBe('PENDING');
    expect(await statusOf(paid.id)).toBe('SUCCEEDED');
    expect(await statusOf(empty.id)).toBe('FAILED');
    const audits = await prisma.auditLog.findMany({ where: { entityId: empty.id } });
    expect(audits).toMatchObject([
      { action: 'PAYMENT_FAILED', actorType: 'SYSTEM', reason: 'No payment was made.' },
    ]);

    const before = await moneyRows();
    expect(await reconcilePending(NOW)).toEqual({ ...NOTHING, checked: 1, unchanged: 1 });
    expect(await moneyRows()).toEqual(before);
  });

  it('says nothing when there is nothing to do', async () => {
    expect(await reconcilePending(NOW)).toEqual(NOTHING);
    expect(await recheckFailed(NOW)).toEqual(NOTHING);
    expect(log).not.toHaveBeenCalled();
  });

  it('credit that had to wait pays the invoice once the payment is released', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921); // ₹10,000
    await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 31 });
    await addCredit(s.leaseId, 400_000);
    expect(await reconcilePending(NOW)).toMatchObject({ released: 1 });
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect([invoice.status, invoice.paidPaise]).toEqual(['PARTIALLY_PAID', 400_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('no answer about one doesn`t stop the others, and isn`t a job failure; logs hold ids and counts only', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const unlucky = await addOnlineOrder(invoiceId, 123_400, { ageMinutes: 50 });
    const paid = await addOnlineOrder(invoiceId, 123_400, { ageMinutes: 40 });
    fakeRazorpay.addPayment(paid.orderId);
    fakeRazorpay.failNext(new GatewayError());

    const run = await reconcilePending(NOW);
    expect(run).toEqual({ ...NOTHING, checked: 2, applied: 1, noAnswer: 1 });
    expect(paymentPollProblem(run)).toBeNull();
    expect(await statusOf(unlucky.id)).toBe('PENDING');
    expect(await statusOf(paid.id)).toBe('SUCCEEDED');
    expect(warns).toHaveBeenCalledWith(
      "Payment poll: couldn't check a payment: Razorpay didn't answer. The next run asks again.",
      { paymentId: unlucky.id },
    );
    expect(errors).not.toHaveBeenCalled();
    const said = JSON.stringify([...log.mock.calls, ...errors.mock.calls, ...warns.mock.calls]);
    for (const secret of ['Priya', 'priya@', '123400', '1,234']) {
      expect(said).not.toContain(secret);
    }
    expect(await reconcilePending(NOW)).toMatchObject({ checked: 1, released: 1 }); // the retry
  });

  // Piece 38d.
  it('a 429 stops the run: the rest aren`t asked, nothing changes, and it isn`t a job failure', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const first = await addOnlineOrder(invoiceId, 100_000, { ageMinutes: 50 });
    const second = await addOnlineOrder(invoiceId, 100_000, { ageMinutes: 40 });
    fakeRazorpay.addPayment(second.orderId);
    fakeRazorpay.failNext(new GatewayBusyError(60));

    const run = await reconcilePending(NOW);
    expect(run).toEqual({ ...NOTHING, checked: 2, rateLimited: 2 });
    expect(paymentPollProblem(run)).toBeNull();
    expect(fakeRazorpay.asked).toEqual([first.orderId]);
    expect([await statusOf(first.id), await statusOf(second.id)]).toEqual(['PENDING', 'PENDING']);
    expect(warns).toHaveBeenCalledWith(
      "Payment poll: couldn't check a payment: Razorpay is rate-limiting us. Stopped this run.",
      { paymentId: first.id, notAsked: 1 },
    );
    expect(errors).not.toHaveBeenCalled();
    // No pause across runs for payments: the next one asks again.
    expect(await reconcilePending(NOW)).toMatchObject({ checked: 2, applied: 1, rateLimited: 0 });
  });

  it('an unexpected error is counted apart, and fails the job', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const broken = await addOnlineOrder(invoiceId, 100_000, { ageMinutes: 50 });
    fakeRazorpay.failNext(new Error('HTTP 401'));

    const run = await reconcilePending(NOW);
    expect(run).toEqual({ ...NOTHING, checked: 1, errors: 1 });
    expect(paymentPollProblem(run)).toBe(
      '1 of 1 payment(s) hit an unexpected error (logged above)',
    );
    expect(errors).toHaveBeenCalledWith('Payment poll: unexpected error while checking a payment', {
      paymentId: broken.id,
      error: 'HTTP 401',
    });
  });
});

describe('recheckFailed', () => {
  it('asks about failed payments from the last 7 days, and only those', async () => {
    const s = await settlementLease();
    const invoiceId = await addInvoice(s.leaseId, 921);
    const add = async (ageMinutes: number) => {
      const order = await addOnlineOrder(invoiceId, 100_000, { ageMinutes });
      await fail(order.id);
      fakeRazorpay.addPayment(order.orderId);
      return order;
    };
    const tooOld = await add(7 * DAY + 1);
    const oldest = await add(7 * DAY);
    const recent = await add(60);
    const pending = await addOnlineOrder(invoiceId, 100_000, { ageMinutes: 60 }); // the poll's

    expect(await recheckFailed(NOW)).toEqual({ ...NOTHING, checked: 2, applied: 2 });
    expect(fakeRazorpay.asked).toEqual([oldest.orderId, recent.orderId]);
    expect(await statusOf(tooOld.id)).toBe('FAILED');
    expect(await statusOf(pending.id)).toBe('PENDING');
  });

  it('a lost webhook on a lease that has ended and settled: the money waits to be refunded', async () => {
    const s = await settledLease();
    const charge = await s.charge(300_000, 'Repainting');
    const { id, orderId } = await addOnlineOrder(charge, 300_000, {
      ageMinutes: 2 * DAY,
      payer: s.priya,
    });
    expect(await reconcilePending(NOW)).toMatchObject({ released: 1 });
    // The Owner gave up on it too, so the invoice takes nothing any more.
    expect((await api(s.owner).post(`/invoices/${charge}/void`, { reason: 'Waived' })).status).toBe(
      200,
    );
    fakeRazorpay.addPayment(orderId); // collected late, and the webhook never came

    expect(await recheckFailed(NOW)).toMatchObject({ applied: 1 });
    const rows = (await api(s.owner).get('/payments?lateCapture=true')).body.items;
    expect(rows).toMatchObject([{ id, appliedPaise: 0, creditedPaise: 300_000 }]);
    const leases = (await api(s.owner).get('/leases?creditToRefund=true')).body.items;
    expect(leases).toMatchObject([{ id: s.leaseId, creditBalancePaise: 300_000 }]);
    await expectLedgerConsistent(s.leaseId);
  });
});
