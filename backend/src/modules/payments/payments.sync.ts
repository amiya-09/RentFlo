import { GatewayPausedError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { razorpay, type GatewayPayment } from '../../lib/razorpay.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { applyCapturedPayment, toCapture } from './payments.capture.js';
import { failPendingPayment } from './payments.fail.js';

// Asking Razorpay what happened to one payment (piece 34b; ARCHITECTURE §3.3, §4.2), for when
// the webhook didn't tell us. The poll, the daily re-check, the Owner's check and the tenant's
// next checkout all use it.
//
// The worker loads this file, so nothing it imports may load the API's env.ts.

// From here on a PENDING payment is released whatever Razorpay says, even if it says nothing:
// until then it reserves its invoice and blocks ending the lease. Safe, because money that
// arrives afterwards is still accepted, as a late capture.
export const GIVE_UP_AFTER_MINUTES = 60;

export function minutesSince(then: Date, now: Date): number {
  return (now.getTime() - then.getTime()) / 60_000;
}

// How long a payment nobody has tried to make may stay open, or 'never' to only find out and
// never give up: the caller goes on using the order (checkout), or knows it was paid.
export type ReleaseAfter = number | 'never';

export type Verdict =
  | { action: 'APPLY'; captures: GatewayPayment[] }
  // `reason` is for the audit row. `failureReason` is what the payer reads; left out, a reason
  // we already have ("card declined") stays.
  | { action: 'RELEASE'; reason: string; failureReason?: string }
  | { action: 'WAIT' };

// What to do about a PENDING payment. Pure, so every time limit can be tested without a
// database. `attempts` is null when Razorpay gave no usable answer. For a FAILED payment only
// APPLY means anything: it has nothing left to release.
export function verdictFor(
  attempts: GatewayPayment[] | null,
  ageMinutes: number,
  releaseAfterMinutes: ReleaseAfter,
): Verdict {
  const giveUp = releaseAfterMinutes !== 'never' && ageMinutes >= GIVE_UP_AFTER_MINUTES;
  // The older reason would mislead in these three cases: money was, or may have been, taken.
  const release = (reason: string): Verdict => ({
    action: 'RELEASE',
    reason,
    failureReason: reason,
  });

  if (attempts === null) {
    return giveUp
      ? release("Razorpay couldn't tell us within 60 minutes whether this was paid.")
      : { action: 'WAIT' };
  }
  const captures = attempts.filter((attempt) => attempt.status === 'captured');
  if (captures.length > 0) {
    return { action: 'APPLY', captures };
  }
  // The bank has approved it, so Razorpay will most likely collect it: waiting is right for
  // everybody, the Owner's check included.
  if (attempts.some((attempt) => attempt.status === 'authorized')) {
    return giveUp
      ? release(
          "The bank approved this payment, but Razorpay hadn't collected the money after 60 minutes.",
        )
      : { action: 'WAIT' };
  }
  if (releaseAfterMinutes === 'never' || ageMinutes < releaseAfterMinutes) {
    return { action: 'WAIT' };
  }
  if (attempts.some((attempt) => attempt.status === 'refunded')) {
    return release('Razorpay refunded this payment.');
  }
  const reason = 'No payment was made.';
  const declined = attempts
    .filter((attempt) => attempt.errorDescription !== null)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  return declined?.errorDescription
    ? { action: 'RELEASE', reason, failureReason: declined.errorDescription }
    : { action: 'RELEASE', reason };
}

export type SyncOutcome =
  | 'APPLIED' // the money is on the invoice now
  | 'MISMATCH' // captured, but not what we asked for: flagged, now or earlier (§3.3)
  | 'RELEASED' // given up on; the invoice is free
  | 'UNCHANGED'; // nothing new, or something else finished it first

async function applyCaptures(
  paymentId: string,
  captures: GatewayPayment[],
  actor: Actor,
): Promise<SyncOutcome> {
  let outcome: SyncOutcome = 'UNCHANGED';
  // Normally one. The oldest first: Razorpay refunds a second one on the same order itself.
  const oldestFirst = [...captures].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const captured of oldestFirst) {
    // The order Razorpay names, not the one we asked about: that's part of the comparison.
    const capture = toCapture(captured, captured.orderId ?? 'none');
    const result = await prisma.$transaction((tx) =>
      applyCapturedPayment(tx, paymentId, capture, actor),
    );
    if (result.outcome === 'APPLIED' || result.outcome === 'MISMATCH') {
      outcome = result.outcome;
    } else if (result.outcome === 'OTHER_CAPTURE') {
      console.error('Razorpay captured a second payment on a paid order; it should refund it.', {
        paymentId,
        razorpayPaymentId: captured.id,
      });
    }
  }
  return outcome;
}

// Throws when Razorpay gives no usable answer, unless it's time to release the payment anyway.
export async function syncOrder(
  paymentId: string,
  {
    now,
    releaseAfterMinutes,
    actor,
  }: {
    now: Date;
    releaseAfterMinutes: ReleaseAfter;
    actor: Actor;
  },
): Promise<SyncOutcome> {
  const { status, razorpayOrderId, createdAt } = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { status: true, razorpayOrderId: true, createdAt: true },
  });
  if (status !== 'PENDING' && status !== 'FAILED') {
    return 'UNCHANGED';
  }
  if (razorpayOrderId === null) {
    throw new Error(`Payment ${paymentId} has no order`); // Payment_order makes this impossible
  }
  const ageMinutes = minutesSince(createdAt, now);

  // Asked with no transaction open: a lock would be held for as long as Razorpay takes. The
  // answer can be out of date by the time we act on it. That's fine: both functions below read
  // the payment again under the Lease lock, and do nothing if something else finished it.
  let attempts: GatewayPayment[] | null = null;
  try {
    attempts = await razorpay.fetchOrderPayments(razorpayOrderId);
  } catch (err) {
    const giveUp = releaseAfterMinutes !== 'never' && ageMinutes >= GIVE_UP_AFTER_MINUTES;
    // Paused: nobody asked Razorpay, so this isn't "no answer in 60 minutes", and giving up now
    // would be our doing, not theirs. Every pause ends with one real question, so an outage still
    // releases these payments, only more slowly (piece 81).
    if (status !== 'PENDING' || !giveUp || err instanceof GatewayPausedError) {
      throw err;
    }
    console.error('Payment released without an answer from Razorpay', {
      paymentId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const verdict = verdictFor(attempts, ageMinutes, releaseAfterMinutes);
  if (verdict.action === 'APPLY') {
    return applyCaptures(paymentId, verdict.captures, actor);
  }
  if (verdict.action === 'WAIT' || status !== 'PENDING') {
    return 'UNCHANGED';
  }
  const { reason, failureReason } = verdict;
  const { outcome } = await prisma.$transaction((tx) =>
    failPendingPayment(tx, paymentId, { reason, failureReason, actor }),
  );
  return outcome === 'FAILED' ? 'RELEASED' : 'UNCHANGED';
}
