import type { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { SYSTEM } from '../invoices/invoices.issue.js';
import type { GatewayRefund } from '../../lib/razorpay.js';
import { applyCapturedPayment, type RazorpayCapture } from '../payments/payments.capture.js';
import { finishRazorpayRefund } from '../refunds/razorpayRefund.finish.js';
import {
  findOurRefund,
  mismatchOf,
  notMadeInApp,
  reportOf,
} from '../refunds/razorpayRefund.report.js';
import { readMessage, type WebhookAction } from './webhooks.payload.js';

// What a message did. `acted`: we did something with it, or had already. `error`: somebody
// should look into it.
interface Handled {
  acted: boolean;
  error: string | null;
}

function notOurs(orderId: string): Handled {
  // Never one we haven't saved yet: checkout gives the tenant the order's id only after our
  // row is committed.
  return { acted: false, error: `No payment of ours has order ${orderId}.` };
}

async function applyCapture(
  tx: Prisma.TransactionClient,
  capture: RazorpayCapture,
): Promise<Handled> {
  const payment = await tx.payment.findUnique({
    where: { razorpayOrderId: capture.orderId },
    select: { id: true },
  });
  if (payment === null) {
    return notOurs(capture.orderId);
  }
  const result = await applyCapturedPayment(tx, payment.id, capture, SYSTEM);
  switch (result.outcome) {
    case 'APPLIED':
    case 'ALREADY_APPLIED':
      return { acted: true, error: null };
    case 'OTHER_CAPTURE':
      return {
        acted: true,
        error: `${capture.razorpayPaymentId} was captured, but this payment was already paid by another one. Razorpay should refund it; check.`,
      };
    case 'MISMATCH':
      return { acted: true, error: result.problem };
  }
}

// Only for people to read: the payment stays PENDING, because the tenant can try again on the
// same order.
//
// No Lease lock: no money moves. The status is in the WHERE, so if a capture is finishing this
// payment right now, the update waits for its row, finds it SUCCEEDED and changes nothing.
async function noteFailedAttempt(
  tx: Prisma.TransactionClient,
  orderId: string,
  reason: string | null,
): Promise<Handled> {
  const payment = await tx.payment.findUnique({
    where: { razorpayOrderId: orderId },
    select: { id: true },
  });
  if (payment === null) {
    return notOurs(orderId);
  }
  if (reason !== null) {
    await tx.payment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: { failureReason: reason },
    });
  }
  return { acted: true, error: null };
}

// Ours: finished as the poll and the Owner's check would, so only the first report counts.
// Not ours: somebody made it in Razorpay's dashboard. Stored and logged, never booked, because
// only the Owner knows which deposit or credit it paid back (27c's refund by hand).
async function finishRefund(tx: Prisma.TransactionClient, refund: GatewayRefund): Promise<Handled> {
  const ours = await findOurRefund(tx, refund);
  if (ours === null) {
    return { acted: false, error: notMadeInApp(refund) };
  }
  const mismatch = mismatchOf(ours, refund);
  if (mismatch !== null) {
    return { acted: true, error: mismatch };
  }
  const result = await finishRazorpayRefund(tx, ours.id, reportOf(refund), SYSTEM);
  return { acted: true, error: result.outcome === 'CONFLICT' ? result.problem : null };
}

async function act(tx: Prisma.TransactionClient, action: WebhookAction): Promise<Handled> {
  switch (action.kind) {
    case 'CAPTURE':
      return applyCapture(tx, action.capture);
    case 'ATTEMPT_FAILED':
      return noteFailedAttempt(tx, action.orderId, action.reason);
    case 'REFUND':
      return finishRefund(tx, action.refund);
    case 'UNUSABLE':
      return { acted: false, error: action.problem };
    case 'IGNORED':
      return { acted: false, error: null };
  }
}

// One message, its signature already checked. Throws only when trying again can help (the
// database is down, say): that's a 500, and Razorpay sends it again.
//
// The event and the work are one transaction. Stored on its own first, an event whose work
// then failed would look like a duplicate when Razorpay retries, and the payment would be lost.
export async function handleRazorpayWebhook(rawBody: Buffer, eventId: string): Promise<void> {
  const { eventType, stored, action } = readMessage(rawBody);

  const error = await prisma.$transaction(async (tx) => {
    // skipDuplicates is ON CONFLICT DO NOTHING. If the same event is being handled right now,
    // this waits for that transaction: committed, count is 0; rolled back, this one inserts
    // and does the work. Taken first, while holding no lock, so nobody waits in a circle.
    const { count } = await tx.webhookEvent.createMany({
      data: [{ provider: 'RAZORPAY', eventId, eventType, payload: stored }],
      skipDuplicates: true,
    });
    if (count === 0) {
      return null; // seen before
    }
    const handled = await act(tx, action);
    await tx.webhookEvent.update({
      where: { provider_eventId: { provider: 'RAZORPAY', eventId } },
      data: { processedAt: handled.acted ? new Date() : null, error: handled.error },
    });
    return handled.error;
  });

  if (error !== null) {
    console.error(`Razorpay webhook ${eventType} (${eventId}): ${error}`);
  }
}
