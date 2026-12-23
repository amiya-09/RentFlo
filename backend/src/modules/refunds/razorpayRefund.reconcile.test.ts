import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayBusyError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, creditOn } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { moneyRows } from '../../test/onlinePaymentHelpers.js';
import {
  captureProblemRefund,
  creditRefund,
  depositRefund,
  finish,
  razorpayRefundOf,
  throughRazorpay,
} from '../../test/razorpayRefundHelpers.js';
import {
  newRefundPollState,
  reconcileRazorpayRefunds,
  refundPollProblem,
  type RefundPollRun,
} from './razorpayRefund.reconcile.js';
import { NO_REASON_GIVEN } from './razorpayRefund.report.js';

// Piece 38b: the refund poll, called as the worker calls it. NOW is 12:00 on 17 Dec in India.
// Refunds are written as 38c will write them (razorpayRefundHelpers), then aged.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');
const NOTHING: RefundPollRun = {
  checked: 0,
  pending: 0,
  processed: 0,
  failed: 0,
  unchanged: 0,
  conflicts: 0,
  noAnswer: 0,
  rateLimited: 0,
  errors: 0,
  pausedUntil: null,
};
const REASON = 'Your account does not have enough balance to carry out the refund operation.';

let errors: ReturnType<typeof vi.spyOn>;
let warns: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Errors and warnings, as one text.
function logged(): string {
  return [...errors.mock.calls, ...warns.mock.calls]
    .flat()
    .map((value: unknown) => JSON.stringify(value))
    .join('\n');
}

// The database sets requestedAt from its own clock, not the test's: set it from NOW.
async function requestedAgo(refundId: string, minutes: number): Promise<void> {
  await prisma.razorpayRefund.update({
    where: { id: refundId },
    data: { requestedAt: new Date(NOW.getTime() - minutes * 60_000) },
  });
}

// Razorpay accepted it as pending, and we heard: PENDING with its rfnd_… id. Returns that id.
async function pendingAtRazorpay(refundId: string): Promise<string> {
  const row = await razorpayRefundOf(refundId);
  const refund = fakeRazorpay.addRefund({
    paymentId: row.razorpayPaymentId,
    amountPaise: row.amountPaise,
    status: 'pending',
    ourRefundId: refundId,
  });
  expect(await finish(refundId, { status: 'pending', razorpayRefundId: refund.id })).toEqual({
    outcome: 'PENDING',
  });
  return refund.id;
}

describe('REQUESTED: look first, send again only if Razorpay has none', () => {
  it('Razorpay has it (the app stopped before hearing back): finished from what it lists, never sent again', async () => {
    const { s, id } = await depositRefund();
    const listed = fakeRazorpay.addRefund({
      paymentId: (await razorpayRefundOf(id)).razorpayPaymentId,
      amountPaise: 1_000_000,
      status: 'processed',
      ourRefundId: id,
    });
    await requestedAgo(id, 3);

    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 1, processed: 1 });
    expect(fakeRazorpay.refundRequests).toEqual([]);
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'PROCESSED',
      razorpayRefundId: listed.id,
      processedAt: NOW,
    });
    const audits = await prisma.auditLog.findMany({
      where: { action: 'RAZORPAY_REFUND_PROCESSED' },
    });
    expect(audits).toMatchObject([{ actorType: 'SYSTEM', entityType: 'DEPOSIT' }]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('Razorpay has none: sent again once, with the same key, and not asked again until an hour', async () => {
    const { s, id } = await creditRefund();
    await requestedAgo(id, 3);
    fakeRazorpay.answerRefunds('pending');

    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 1, pending: 1 });
    expect(fakeRazorpay.refundRequests).toEqual([id]);
    expect(fakeRazorpay.refunds).toMatchObject([
      { paymentId: `pay_${s.sourceId}`, amountPaise: 300_000, ourRefundId: id },
    ]);
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'PENDING',
      razorpayRefundId: fakeRazorpay.refunds[0]!.id,
    });
    // PENDING, requested 3 minutes ago: the webhook normally comes first.
    expect(await reconcileRazorpayRefunds(NOW)).toEqual(NOTHING);
    await expectLedgerConsistent(s.leaseId);
  });

  it('refused when sent again: undone at once, with Razorpay`s words', async () => {
    const { s, id, ledgerId } = await creditRefund();
    await requestedAgo(id, 3);
    fakeRazorpay.answerRefunds({ refuse: REASON });

    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 1, failed: 1 });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'FAILED',
      razorpayRefundId: null,
      failureReason: REASON,
    });
    expect(await creditOn(s.leaseId)).toBe(300_000);
    const reversal = await prisma.creditTransaction.findUniqueOrThrow({
      where: { reversesId: ledgerId },
    });
    expect(reversal).toMatchObject({
      type: 'REFUND_REVERSAL',
      amountPaise: 300_000,
      reason: `Razorpay couldn't send it: ${REASON}`,
    });
    expect(await reconcileRazorpayRefunds(NOW)).toEqual(NOTHING); // FAILED is final
    await expectLedgerConsistent(s.leaseId);
  });

  it('2 minutes old or younger: left alone, the request may still be on its way', async () => {
    const { id } = await depositRefund();
    for (const minutes of [0, 1, 2]) {
      await requestedAgo(id, minutes);
      expect(await reconcileRazorpayRefunds(NOW)).toEqual(NOTHING);
    }
    expect(fakeRazorpay.refundLists).toEqual([]);
  });

  it('a capture-problem refund, processed when sent again, resolves its problem', async () => {
    const { s } = await depositRefund();
    const invoiceId = await addInvoice(s.leaseId, 950, { totalPaise: 500_000 });
    const { paymentId, refundId } = await captureProblemRefund(invoiceId, 500_000);
    await requestedAgo(refundId, 5);

    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 1, processed: 1 });
    expect(fakeRazorpay.refunds).toMatchObject([
      { paymentId: `pay_${paymentId}`, amountPaise: 400_000, ourRefundId: refundId },
    ]);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment).toMatchObject({ status: 'FAILED', captureResolvedAt: NOW });
    expect(payment.captureResolutionNote).toMatch(/^Refunded through Razorpay \(rfnd_fake\d+\)\.$/);
  });
});

describe('PENDING: asked after an hour', () => {
  it('processed is recorded, failed is undone with "Razorpay gave no reason."; then never asked again', async () => {
    const { s, id: first } = await depositRefund();
    const second = await throughRazorpay('DEPOSIT', await s.refund(500_000), s.sourceId);
    const firstRfnd = await pendingAtRazorpay(first);
    const secondRfnd = await pendingAtRazorpay(second);
    await requestedAgo(first, 60);
    await requestedAgo(second, 60);
    expect(await reconcileRazorpayRefunds(NOW)).toEqual(NOTHING);

    await requestedAgo(first, 61);
    await requestedAgo(second, 61);
    fakeRazorpay.setRefund(firstRfnd, { status: 'processed' });
    fakeRazorpay.setRefund(secondRfnd, { status: 'failed' });
    expect(await reconcileRazorpayRefunds(NOW)).toEqual({
      ...NOTHING,
      checked: 2,
      processed: 1,
      failed: 1,
    });
    expect(fakeRazorpay.refundRequests).toEqual([]);
    expect(await razorpayRefundOf(first)).toMatchObject({ state: 'PROCESSED' });
    expect(await razorpayRefundOf(second)).toMatchObject({
      state: 'FAILED',
      razorpayRefundId: secondRfnd,
      failureReason: NO_REASON_GIVEN,
    });
    const deposit = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId: s.leaseId },
      include: { transactions: { where: { type: 'REFUND_REVERSAL' } } },
    });
    expect(deposit.balancePaise).toBe(DEPOSIT - 1_000_000); // the ₹5,000 is back
    expect(deposit.transactions).toMatchObject([
      { amountPaise: 500_000, reason: "Razorpay couldn't send it: Razorpay gave no reason." },
    ]);

    const before = await moneyRows();
    expect(await reconcileRazorpayRefunds(NOW)).toEqual(NOTHING);
    expect(await moneyRows()).toEqual(before);
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('what the poll won`t act on', () => {
  it('a refund Razorpay doesn`t list, or lists as something else: unchanged, logged, never sent', async () => {
    const { s, id: gone } = await depositRefund();
    const other = await throughRazorpay('DEPOSIT', await s.refund(500_000), s.sourceId);
    expect(await finish(gone, { status: 'pending', razorpayRefundId: 'rfnd_gone' })).toEqual({
      outcome: 'PENDING',
    });
    fakeRazorpay.addRefund({
      paymentId: `pay_${s.sourceId}`,
      amountPaise: 400_000, // ours is ₹5,000
      status: 'processed',
      ourRefundId: other,
    });
    await requestedAgo(gone, 90);
    await requestedAgo(other, 90);
    const before = await moneyRows();

    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 2, conflicts: 2 });
    expect(await moneyRows()).toEqual(before);
    expect(fakeRazorpay.refundRequests).toEqual([]);
    expect(await razorpayRefundOf(gone)).toMatchObject({ state: 'PENDING' });
    expect(await razorpayRefundOf(other)).toMatchObject({ state: 'REQUESTED' });
    expect(logged()).toContain(`Razorpay lists no refund rfnd_gone of pay_${s.sourceId}.`);
    expect(logged()).toContain(
      `as ₹4,000 of pay_${s.sourceId}, but refund ${other} is ₹5,000 of pay_${s.sourceId}.`,
    );
  });

  it('Razorpay not answering stops one refund, not the others, and isn`t a job failure', async () => {
    const { s, id: first } = await depositRefund();
    const second = await throughRazorpay('DEPOSIT', await s.refund(500_000), s.sourceId);
    await requestedAgo(first, 10);
    await requestedAgo(second, 5);
    fakeRazorpay.failNext(); // the oldest is asked first

    const run = await reconcileRazorpayRefunds(NOW);
    expect(run).toEqual({ ...NOTHING, checked: 2, processed: 1, noAnswer: 1 });
    expect(refundPollProblem(run)).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    expect(await razorpayRefundOf(first)).toMatchObject({ state: 'REQUESTED' });
    expect(await razorpayRefundOf(second)).toMatchObject({ state: 'PROCESSED' });
    expect(logged()).toContain(first);

    // The next run tries it again.
    expect(await reconcileRazorpayRefunds(NOW)).toEqual({ ...NOTHING, checked: 1, processed: 1 });
    expect(fakeRazorpay.refundRequests).toEqual([second, first]);
    await expectLedgerConsistent(s.leaseId);
  });
});

// Piece 38d: Razorpay's HTTP 429, and Razorpay silent for long. `state` is what the worker keeps
// between runs.
describe('Razorpay rate-limits us, or stays silent', () => {
  const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  const busy = (seconds = 60) => fakeRazorpay.failNext(new GatewayBusyError(seconds));

  it('a 429 stops the run: nothing changes, nothing more is asked, and the next run goes ahead', async () => {
    const { s, id: first } = await depositRefund();
    const second = await throughRazorpay('DEPOSIT', await s.refund(500_000), s.sourceId);
    await requestedAgo(first, 10);
    await requestedAgo(second, 5);
    const before = await moneyRows();
    const state = newRefundPollState();
    busy();

    const run = await reconcileRazorpayRefunds(NOW, state);
    expect(run).toEqual({ ...NOTHING, checked: 2, rateLimited: 2, pausedUntil: at(15) });
    expect(refundPollProblem(run)).toBeNull();
    expect(fakeRazorpay.refundLists).toHaveLength(1);
    expect(fakeRazorpay.refundRequests).toEqual([]);
    expect(await moneyRows()).toEqual(before);
    expect(warns).toHaveBeenCalledWith(
      "Refund poll: couldn't check a refund: Razorpay is rate-limiting us. Stopped this run.",
      { refundId: first, notAsked: 1 },
    );
    expect(errors).not.toHaveBeenCalled();

    expect(await reconcileRazorpayRefunds(at(15), state)).toEqual({
      ...NOTHING,
      checked: 2,
      processed: 2,
    });
    expect(state).toMatchObject({ streak: 0, pausedUntil: null });
    await expectLedgerConsistent(s.leaseId);
  });

  it('backs off 15, 30, then 60 minutes; from the 4th in a row one error line; a clean run resets it', async () => {
    const { id } = await depositRefund();
    await requestedAgo(id, 10);
    const state = newRefundPollState();
    const run = (minutes: number) => reconcileRazorpayRefunds(at(minutes), state);
    const loud =
      'Refund poll has been rate-limited by Razorpay for over an hour; 1 refund(s) waiting';

    // The schedule started this run 30 s late and the next one on time: that one still goes ahead.
    busy();
    expect((await run(0.5)).pausedUntil).toEqual(at(15.5));
    busy();
    expect((await run(15)).pausedUntil).toEqual(at(45)); // 2nd in a row: one run skipped
    expect(await run(30)).toEqual({ ...NOTHING, checked: 1, rateLimited: 1, pausedUntil: at(45) });
    busy();
    expect((await run(45)).pausedUntil).toEqual(at(105)); // 3rd: an hour
    for (const minutes of [60, 75, 90]) {
      expect(await run(minutes)).toMatchObject({ rateLimited: 1, pausedUntil: at(105) });
    }
    expect(fakeRazorpay.refundLists).toHaveLength(3); // skipped runs asked nothing
    expect(errors).not.toHaveBeenCalled();

    busy();
    expect((await run(105)).pausedUntil).toEqual(at(165)); // 4th: never above an hour
    expect(errors.mock.calls).toEqual([[loud]]);

    expect(await run(165)).toEqual({ ...NOTHING, checked: 1, processed: 1 });
    expect(state).toMatchObject({ streak: 0, pausedUntil: null });
  });

  it('a longer Retry-After wins over the step, up to an hour', async () => {
    const { id } = await depositRefund();
    await requestedAgo(id, 10);
    busy(1800);
    expect((await reconcileRazorpayRefunds(NOW, newRefundPollState())).pausedUntil).toEqual(at(30));
    busy(7200);
    expect((await reconcileRazorpayRefunds(NOW, newRefundPollState())).pausedUntil).toEqual(at(60));
  });

  it('no answer about a refund for an hour: one error line a run, until it answers', async () => {
    const { id } = await depositRefund();
    await requestedAgo(id, 10);
    const state = newRefundPollState();
    for (const minutes of [0, 15, 30, 45]) {
      fakeRazorpay.failNext();
      expect(await reconcileRazorpayRefunds(at(minutes), state)).toMatchObject({ noAnswer: 1 });
    }
    expect(errors).not.toHaveBeenCalled();
    expect(state.pausedUntil).toBeNull(); // no answer isn't a reason to back off

    fakeRazorpay.failNext();
    const run = await reconcileRazorpayRefunds(at(60), state);
    expect(refundPollProblem(run)).toBeNull();
    expect(errors.mock.calls).toEqual([
      [
        "Refund poll: Razorpay hasn't answered about 1 refund(s) for over an hour",
        { refundIds: [id] },
      ],
    ]);

    expect(await reconcileRazorpayRefunds(at(75), state)).toMatchObject({ processed: 1 });
    expect(state.noAnswerSince.size).toBe(0);
  });

  it('nothing due forgets the backoff and the silences', async () => {
    const state = {
      pausedUntil: at(60),
      streak: 3,
      noAnswerSince: new Map([['finished-meanwhile', NOW]]),
    };
    expect(await reconcileRazorpayRefunds(NOW, state)).toEqual(NOTHING);
    expect(state).toEqual(newRefundPollState());
  });

  it('an unexpected error is counted apart, and fails the job; the others are still checked', async () => {
    const { s, id: first } = await depositRefund();
    const second = await throughRazorpay('DEPOSIT', await s.refund(500_000), s.sourceId);
    await requestedAgo(first, 10);
    await requestedAgo(second, 5);
    fakeRazorpay.failNext(new Error('HTTP 401'));

    const run = await reconcileRazorpayRefunds(NOW);
    expect(run).toEqual({ ...NOTHING, checked: 2, processed: 1, errors: 1 });
    expect(refundPollProblem(run)).toBe('1 of 2 refund(s) hit an unexpected error (logged above)');
    expect(errors).toHaveBeenCalledWith('Refund poll: unexpected error while checking a refund', {
      refundId: first,
      error: 'HTTP 401',
    });
  });
});
