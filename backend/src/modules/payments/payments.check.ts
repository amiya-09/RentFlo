import { AppError, notFound } from '../../lib/AppError.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { getInvoice } from '../invoices/invoices.service.js';
import type { InvoiceDetail } from '../invoices/invoices.views.js';
import { getPaymentItem } from './payments.service.js';
import { GIVE_UP_AFTER_MINUTES, syncOrder } from './payments.sync.js';
import type { PaymentListItem } from './payments.views.js';

// POST /payments/:id/check (piece 34b, ARCHITECTURE §3.3): the Owner asks Razorpay now instead
// of waiting for the poll. Mostly because a payment in progress stops them from ending a lease,
// or a tenant says they've paid.

// A discriminated union: `releasableAt` is a date exactly when the outcome is IN_PROGRESS.
export type CheckPaymentResult = { payment: PaymentListItem; invoice: InvoiceDetail } & (
  | { outcome: 'IN_PROGRESS'; releasableAt: Date } // from then on a check releases it
  | { outcome: 'PAID' | 'NOT_PAID' | 'CAPTURE_PROBLEM'; releasableAt: null }
);

export async function checkPayment(
  paymentId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<CheckPaymentResult> {
  const found = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { method: true, status: true, invoiceId: true },
  });
  if (found === null) {
    throw notFound('Payment');
  }
  if (found.method !== 'RAZORPAY' || found.status === 'REFUNDED') {
    throw new AppError(
      409,
      found.method === 'RAZORPAY'
        ? 'This payment was refunded, so there is nothing to check.'
        : 'Only an online payment can be checked with Razorpay.',
      'INVALID_STATUS',
    );
  }

  // Asks nothing about a payment that has succeeded. 0 minutes: the Owner wants the invoice
  // free now, and money that still arrives is accepted as a late capture.
  await syncOrder(paymentId, {
    now: new Date(),
    releaseAfterMinutes: 0,
    actor: { actorType: claims.role, actorUserId: claims.userId, ip },
  });

  // The answer comes from what's stored now, not from what this check did, so it's also right
  // when a webhook finished the payment a moment earlier.
  const payment = await getPaymentItem(paymentId);
  const invoice = await getInvoice(found.invoiceId);
  if (payment.status === 'PENDING') {
    const releasableAt = new Date(payment.createdAt.getTime() + GIVE_UP_AFTER_MINUTES * 60_000);
    return { outcome: 'IN_PROGRESS', payment, invoice, releasableAt };
  }
  if (payment.status === 'FAILED') {
    const outcome = payment.captureProblem === null ? 'NOT_PAID' : 'CAPTURE_PROBLEM';
    return { outcome, payment, invoice, releasableAt: null };
  }
  return { outcome: 'PAID', payment, invoice, releasableAt: null };
}
