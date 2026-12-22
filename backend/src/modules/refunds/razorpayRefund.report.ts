import type { Prisma } from '../../../generated/prisma/client.js';
import { formatRupees } from '../../lib/money.js';
import type { GatewayRefund } from '../../lib/razorpay.js';
import { idParamsSchema } from '../../lib/validation.js';
import type { RefundReport } from './razorpayRefund.finish.js';

// Razorpay's view of a refund, matched to ours (piece 38b). The webhook and the poll both
// start here, so they find the same row and report the same thing.

// Razorpay's refund has no field saying why it failed. The undo's reason reads "Razorpay
// couldn't send it: Razorpay gave no reason."
export const NO_REASON_GIVEN = 'Razorpay gave no reason.';

// What Razorpay says about one refund, as finishRazorpayRefund takes it. Its status, never the
// event's name: events can come late, and finishRazorpayRefund ignores one that goes back.
export function reportOf(refund: GatewayRefund): RefundReport {
  if (refund.status === 'failed') {
    return { status: 'failed', razorpayRefundId: refund.id, reason: NO_REASON_GIVEN };
  }
  return { status: refund.status, razorpayRefundId: refund.id };
}

export interface OurRefund {
  id: string;
  razorpayPaymentId: string;
  amountPaise: number;
}

const ourRefundSelect = { id: true, razorpayPaymentId: true, amountPaise: true } as const;

// Ours, by its rfnd_… id once we know it, else by the key in its notes (a refund we asked for
// but never heard back about). null: not made in the app.
export async function findOurRefund(
  tx: Prisma.TransactionClient,
  refund: GatewayRefund,
): Promise<OurRefund | null> {
  const byId = await tx.razorpayRefund.findUnique({
    where: { razorpayRefundId: refund.id },
    select: ourRefundSelect,
  });
  if (byId !== null) {
    return byId;
  }
  // Notes are free text: only a UUID can be one of our ids, and anything else would make
  // Postgres refuse the query (a uuid column).
  const key = idParamsSchema.safeParse({ id: refund.ourRefundId });
  if (!key.success) {
    return null;
  }
  return tx.razorpayRefund.findUnique({ where: { id: key.data.id }, select: ourRefundSelect });
}

// Why `refund` can't be the Razorpay side of `ours`, or null when it can. Our key is in its
// notes, so this shouldn't happen; if it does, nothing is booked on a guess.
export function mismatchOf(ours: OurRefund, refund: GatewayRefund): string | null {
  if (refund.paymentId !== ours.razorpayPaymentId || refund.amountPaise !== ours.amountPaise) {
    return `Razorpay reports ${refund.id} as ${formatRupees(refund.amountPaise)} of ${refund.paymentId}, but refund ${ours.id} is ${formatRupees(ours.amountPaise)} of ${ours.razorpayPaymentId}.`;
  }
  return null;
}

// For the webhook's stored error and the log: a refund somebody made in Razorpay's dashboard.
// Our books never book it on their own: whoever made it records it by hand (27c).
export function notMadeInApp(refund: GatewayRefund): string {
  return `${refund.id} (${formatRupees(refund.amountPaise)} of ${refund.paymentId}) wasn't made in the app. Record it as a refund by hand.`;
}
