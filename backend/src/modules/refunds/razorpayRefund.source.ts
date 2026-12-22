import type { Prisma } from '../../../generated/prisma/client.js';
import { validationFailed } from '../../lib/AppError.js';
import { formatRupees } from '../../lib/money.js';
import type { RazorpayRefundBody } from './refunds.schemas.js';

// The online payment a refund through Razorpay goes back through (piece 38c; ARCHITECTURE §5
// "Refunds through Razorpay"). Razorpay sends the money to the card or UPI account it came
// from, out of our Razorpay balance, so the payee is whoever made that payment.

// Razorpay refuses a normal refund of a payment more than 6 months old. 180 days is a little
// under, so we never ask for one it would refuse.
export const REFUNDABLE_FOR_DAYS = 180;

const DAY = 24 * 60 * 60_000;

const source = ['sourcePaymentId'];

function wrongSource(message: string) {
  return validationFailed([{ path: source, message }]);
}

// Who made the payment, read before any lock: the payee's Tenant row is locked first (27c's
// lock order), and a payment's payer never changes. Checked again, and properly, by
// checkSource under the locks.
export async function sourcePayer(
  tx: Prisma.TransactionClient,
  body: RazorpayRefundBody,
): Promise<string> {
  const payment = await tx.payment.findUnique({
    where: { id: body.sourcePaymentId },
    select: { paidByTenantId: true },
  });
  if (payment === null || payment.paidByTenantId === null) {
    throw wrongSource('Choose an online payment made on this lease.');
  }
  return payment.paidByTenantId;
}

// What's left to send back through a payment: its amount, less every refund through it that
// hasn't failed. Also what GET /payments shows as refundablePaise.
export function roomOf(
  amountPaise: number,
  refunds: { amountPaise: number; state: string }[],
): number {
  const sent = refunds
    .filter((refund) => refund.state !== 'FAILED')
    .reduce((sum, refund) => sum + refund.amountPaise, 0);
  return amountPaise - sent;
}

export function tooOld(paidAt: Date | null, now: Date): boolean {
  return paidAt === null || now.getTime() - paidAt.getTime() > REFUNDABLE_FOR_DAYS * DAY;
}

// The payment checked, and Razorpay's id for it: what a RazorpayRefund row needs.
export interface RazorpaySource {
  paymentId: string;
  razorpayPaymentId: string;
}

// PRECONDITION: the caller holds the Lease lock of every lease in `leaseIds`, so the room
// below can't change before the refund is written: every refund through this payment is made,
// and finished, under its lease's lock. `leaseId` is the lease the refund comes from: its
// deposit's or its credit's. Every problem at once, so the form can show them together.
export async function checkSource(
  tx: Prisma.TransactionClient,
  body: RazorpayRefundBody,
  { leaseIds, leaseId, now }: { leaseIds: string[]; leaseId: string; now: Date },
): Promise<RazorpaySource> {
  const payment = await tx.payment.findUnique({
    where: { id: body.sourcePaymentId },
    select: {
      method: true,
      status: true,
      amountPaise: true,
      paidAt: true,
      receiptNumber: true,
      razorpayPaymentId: true,
      paidByTenantId: true,
      invoice: { select: { leaseId: true } },
      razorpayRefunds: { select: { amountPaise: true, state: true } },
    },
  });
  if (payment === null || !leaseIds.includes(payment.invoice.leaseId)) {
    throw wrongSource('Choose an online payment made on this lease.');
  }
  if (
    payment.method !== 'RAZORPAY' ||
    payment.status !== 'SUCCEEDED' ||
    payment.razorpayPaymentId === null ||
    payment.paidByTenantId === null
  ) {
    throw wrongSource(
      'Only an online payment that went through can carry a refund back. Refund by cash, UPI or bank transfer instead.',
    );
  }
  const member = await tx.leaseTenant.findUnique({
    where: { leaseId_tenantId: { leaseId, tenantId: payment.paidByTenantId } },
    select: { tenantId: true },
  });
  if (member === null) {
    throw wrongSource(
      "Whoever made this payment isn't on this lease, so the money can't go back through it.",
    );
  }
  if (tooOld(payment.paidAt, now)) {
    throw wrongSource(
      "Razorpay can't refund a payment more than 6 months old. Choose a later payment, or refund by bank transfer.",
    );
  }
  const room = roomOf(payment.amountPaise, payment.razorpayRefunds);
  if (body.amountPaise > room) {
    throw wrongSource(
      room === 0
        ? `All of ${payment.receiptNumber} has gone back through Razorpay already. Choose another payment.`
        : `At most ${formatRupees(room)} of ${payment.receiptNumber} can still go back through Razorpay.`,
    );
  }
  return { paymentId: body.sourcePaymentId, razorpayPaymentId: payment.razorpayPaymentId };
}
