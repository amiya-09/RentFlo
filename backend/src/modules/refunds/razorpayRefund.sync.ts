import { prisma } from '../../lib/prisma.js';
import { razorpay, type RefundAnswer } from '../../lib/razorpay.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { minutesSince } from '../payments/payments.sync.js';
import {
  finishRazorpayRefund,
  type FinishOutcome,
  type RefundReport,
} from './razorpayRefund.finish.js';
import { mismatchOf, reportOf } from './razorpayRefund.report.js';

// Asking Razorpay what happened to one of our refunds (piece 38b; ARCHITECTURE §5 "Refunds
// through Razorpay"), for when the webhook didn't tell us. The poll and the Owner's check use
// it; both end in finishRazorpayRefund, as the webhook does, so only the first report counts.
//
// The worker loads this file, so nothing it imports may load the API's env.ts.

// The request itself gives up after 10 seconds (lib/razorpay.ts) and then finishes the refund
// with whatever it heard. A refund still REQUESTED after this got no clear answer, or the app
// stopped in between, so asking again can't overlap the first request.
export const RESEND_AFTER_MINUTES = 2;

function finishInTransaction(
  refundId: string,
  report: RefundReport,
  actor: Actor,
): Promise<FinishOutcome> {
  return prisma.$transaction((tx) => finishRazorpayRefund(tx, refundId, report, actor));
}

// Razorpay's answer to "refund this", finished. A refusal undoes the refund at once.
export function finishWithAnswer(
  refundId: string,
  answer: RefundAnswer,
  actor: Actor,
): Promise<FinishOutcome> {
  const report: RefundReport =
    answer.outcome === 'REFUSED'
      ? { status: 'failed', razorpayRefundId: null, reason: answer.reason }
      : reportOf(answer.refund);
  return finishInTransaction(refundId, report, actor);
}

function conflict(refundId: string, problem: string): FinishOutcome {
  // Ids only: no names or amounts in logs beyond what the problem itself says.
  console.error('Razorpay refund needs a look', { refundId, problem });
  return { outcome: 'CONFLICT', problem };
}

// Throws when Razorpay gives no usable answer (GatewayError): nothing changed, ask again later.
export async function syncRazorpayRefund(
  refundId: string,
  { now, actor }: { now: Date; actor: Actor },
): Promise<FinishOutcome> {
  const ours = await prisma.razorpayRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      id: true,
      state: true,
      razorpayPaymentId: true,
      razorpayRefundId: true,
      amountPaise: true,
      requestedAt: true,
    },
  });
  // Final: our books undid it, and it's never sent again.
  if (ours.state === 'FAILED') {
    return { outcome: 'UNCHANGED' };
  }

  // Asked with no transaction open, as syncOrder: no lock is held while Razorpay takes its time.
  // finishRazorpayRefund reads the row again under the Lease lock and ignores a stale answer.
  //
  // Look first, send second. A repeat with the same key makes no second refund, Razorpay says,
  // but not what it answers; a refund found here is never asked for again.
  const listed = await razorpay.fetchPaymentRefunds(ours.razorpayPaymentId);
  const found =
    listed.find((refund) => refund.id === ours.razorpayRefundId) ??
    listed.find((refund) => refund.ourRefundId === ours.id);

  if (found !== undefined) {
    const problem = mismatchOf(ours, found);
    if (problem !== null) {
      return conflict(ours.id, problem);
    }
    return finishInTransaction(ours.id, reportOf(found), actor);
  }

  if (ours.state !== 'REQUESTED') {
    // Razorpay gave us its id, so it should list it.
    return conflict(
      ours.id,
      `Razorpay lists no refund ${ours.razorpayRefundId} of ${ours.razorpayPaymentId}.`,
    );
  }
  if (minutesSince(ours.requestedAt, now) < RESEND_AFTER_MINUTES) {
    return { outcome: 'UNCHANGED' }; // the request may still be on its way
  }
  // Razorpay never got it, or never made it: ask again, with the same key.
  const answer = await razorpay.refundPayment({
    razorpayPaymentId: ours.razorpayPaymentId,
    amountPaise: ours.amountPaise,
    idempotencyKey: ours.id,
  });
  return finishWithAnswer(ours.id, answer, actor);
}
