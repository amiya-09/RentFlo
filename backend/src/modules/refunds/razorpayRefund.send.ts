import { GatewayBusyError, GatewayError, GatewayPausedError } from '../../lib/AppError.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { razorpay, type RefundAnswer } from '../../lib/razorpay.js';
import type { Warning } from '../../lib/warnings.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { withFullStop } from './razorpayRefund.finish.js';
import { finishWithAnswer } from './razorpayRefund.sync.js';

// The second half of a refund through Razorpay (piece 38c): our books already hold it,
// committed, and now Razorpay is asked. No transaction is open: a lock would be held for as
// long as Razorpay takes.
//
// What the screen needs to hear, as warnings: the request itself still succeeded (201), because
// the refund is written and numbered either way.
export async function sendRazorpayRefund(refundId: string, actor: Actor): Promise<Warning[]> {
  const row = await prisma.razorpayRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      razorpayPaymentId: true,
      amountPaise: true,
      depositRefund: { select: { number: true } },
      creditRefund: { select: { number: true } },
    },
  });
  const number = row.depositRefund?.number ?? row.creditRefund?.number ?? null;
  const what = number ?? 'The refund of this capture problem';

  let answer: RefundAnswer;
  try {
    answer = await razorpay.refundPayment({
      razorpayPaymentId: row.razorpayPaymentId,
      amountPaise: row.amountPaise,
      idempotencyKey: refundId,
    });
  } catch (err) {
    if (!(err instanceof GatewayError)) {
      throw err; // our bug or our config: a 500, and the poll will try again
    }
    // First: a GatewayBusyError is a GatewayError too. Razorpay turned the request away before
    // making anything, and the poll sends it with the same key once it may (piece 38d).
    // A paused one isn't "too many requests" (piece 81): it's told as "didn't answer" below.
    if (err instanceof GatewayBusyError && !(err instanceof GatewayPausedError)) {
      return [
        {
          code: 'RAZORPAY_BUSY',
          message: `${what} is recorded, but Razorpay is getting too many requests right now, so it isn't sent yet. The app sends it within the hour; you can also check it.`,
        },
      ];
    }
    // Nothing is undone, whether Razorpay stayed silent or wasn't asked: the row stays
    // REQUESTED, and older than 2 minutes the poll looks for it and sends it again with the
    // same key, which can't make a second refund.
    return [
      {
        code: 'RAZORPAY_NO_ANSWER',
        message: `${what} is recorded, but Razorpay didn't answer. The app asks again within 15 minutes; you can also check it.`,
      },
    ];
  }

  const { outcome } = await finishWithAnswer(refundId, answer, actor);
  if (outcome !== 'FAILED') {
    return [];
  }
  const reason =
    answer.outcome === 'REFUSED' ? withFullStop(answer.reason) : 'Razorpay gave no reason.';
  // A capture problem's money was never in our books, so nothing was undone.
  const after =
    number === null
      ? 'The capture problem stays open.'
      : 'It was undone, so the money is back where it was. Refund it another way, or try again later.';
  return [
    {
      code: 'RAZORPAY_REFUSED',
      message: `Razorpay refused ${number ?? 'the refund of this capture problem'} (${formatRupees(row.amountPaise)}): ${reason} ${after}`,
    },
  ];
}
