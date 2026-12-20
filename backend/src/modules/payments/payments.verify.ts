import { razorpayEnv } from '../../config/razorpayEnv.js';
import { AppError, GatewayError, notFound } from '../../lib/AppError.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { verifyCheckoutSignature } from '../../lib/razorpaySignature.js';
import { getMyInvoice, type MyInvoiceDetail } from '../invoices/myInvoices.service.js';
import { getMyPayment, type MyPaymentListItem } from './myPayments.service.js';
import type { VerifyCheckoutBody } from './payments.schemas.js';
import { syncOrder } from './payments.sync.js';

// POST /me/payments/:id/verify (piece 35b, ARCHITECTURE §3.3): Razorpay's window has closed and
// handed the browser a payment id and a signature. The tenant wants to know now, not when the
// webhook comes.
//
// The signature proves that somebody paid this order, not how much was taken. So it only lets us
// ask: what Razorpay answers is what counts, through the same syncOrder as everywhere else.

export interface VerifyResult {
  // PAID: it arrived. CONFIRMING: it was paid, but we can't say it has arrived yet; the webhook
  // or the poll will. NEEDS_CHECK: Razorpay took something else than we asked for.
  outcome: 'PAID' | 'CONFIRMING' | 'NEEDS_CHECK';
  payment: MyPaymentListItem;
  invoice: MyInvoiceDetail;
}

export async function verifyCheckout(
  tenantId: string,
  paymentId: string,
  body: VerifyCheckoutBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<VerifyResult> {
  // Only the person who paid: nobody else was handed a signature. An offline payment never had an
  // order, so it's the same 404.
  const found = await prisma.payment.findFirst({
    where: { id: paymentId, paidByTenantId: tenantId, method: 'RAZORPAY' },
    select: { invoiceId: true, razorpayOrderId: true },
  });
  if (found === null) {
    throw notFound('Payment');
  }
  const genuine = verifyCheckoutSignature(
    {
      orderId: found.razorpayOrderId!, // ours, never the browser's; online, so it has one (CHECK)
      razorpayPaymentId: body.razorpayPaymentId,
      signature: body.razorpaySignature,
    },
    razorpayEnv.RAZORPAY_KEY_SECRET,
  );
  if (!genuine) {
    console.error('Checkout refused: invalid signature', { paymentId });
    throw new AppError(
      400,
      "We couldn't confirm this payment. If you were charged, it will appear here within about 30 minutes.",
    );
  }

  try {
    // 'never': they have just paid, so however old the order is, it mustn't be given up on.
    await syncOrder(paymentId, {
      now: new Date(),
      releaseAfterMinutes: 'never',
      actor: { actorType: claims.role, actorUserId: claims.userId, ip },
    });
  } catch (err) {
    // No answer isn't the tenant's problem, and an error here would make them pay again.
    if (!(err instanceof GatewayError)) {
      throw err;
    }
  }

  // Read again: what's stored now is the answer, whoever stored it (a webhook may have been first).
  const payment = await getMyPayment(tenantId, paymentId);
  const invoice = await getMyInvoice(tenantId, found.invoiceId);
  return { outcome: outcomeOf(payment), payment, invoice };
}

function outcomeOf(payment: MyPaymentListItem): VerifyResult['outcome'] {
  if (payment.status === 'NEEDS_CHECK') {
    return 'NEEDS_CHECK';
  }
  // FAILED too: we had given up on the order, and Razorpay hasn't collected the money yet. It's
  // accepted when it comes, as a late capture.
  return payment.status === 'PENDING' || payment.status === 'FAILED' ? 'CONFIRMING' : 'PAID';
}
