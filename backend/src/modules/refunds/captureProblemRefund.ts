import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { razorpay, type GatewayPayment } from '../../lib/razorpay.js';
import type { Warning } from '../../lib/warnings.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { hasOpenCaptureProblem } from '../payments/payments.rules.js';
import { getPaymentItem } from '../payments/payments.service.js';
import type { PaymentListItem } from '../payments/payments.views.js';
import { readRazorpayRefundView, type RazorpayRefundView } from './razorpayRefund.check.js';
import { sendRazorpayRefund } from './razorpayRefund.send.js';

// POST /payments/:id/refund-capture-problem (piece 38c; ARCHITECTURE §3.3, §5 "Refunds through
// Razorpay"): Razorpay captured money that doesn't match this payment, so none of it was ever
// in our books (a capture problem), and the Owner sends it back where it came from. No ledger
// row and no RFD number: no money leaves our books. Processed, it resolves the problem
// (finishRazorpayRefund).

export interface CaptureProblemRefundResult {
  payment: PaymentListItem; // allowedActions as they are now
  razorpayRefund: RazorpayRefundView;
  warnings: Warning[]; // RAZORPAY_REFUSED (nothing to undo) or RAZORPAY_NO_ANSWER
}

const UNFINISHED = ['REQUESTED', 'PENDING'] as const;

// The index that allows one refund per capture problem that hasn't failed (38a migration).
const ONE_CAPTURE_REFUND = 'RazorpayRefund_one_capture_refund';

function inProgress(): AppError {
  return new AppError(
    409,
    "This payment's money is already on its way back through Razorpay. Check that refund, or wait: Razorpay takes up to 5 working days.",
    'REFUND_IN_PROGRESS',
  );
}

async function notOpen(
  tx: Prisma.TransactionClient,
  payment: { captureResolvedAt: Date | null },
): Promise<AppError> {
  if (payment.captureResolvedAt === null) {
    return new AppError(409, 'This payment has no capture problem to refund.', 'INVALID_STATUS');
  }
  const { timezone } = await readBillingSettings(tx);
  const day = toDateOnly(todayIn(timezone, payment.captureResolvedAt));
  return new AppError(
    409,
    `This capture problem was resolved on ${day}, so it has been dealt with.`,
    'INVALID_STATUS',
  );
}

// Which of Razorpay's payments to send back: the one it captured on this order. Asked, not read
// from captureProblem's text, which is for people. Only one, and in rupees: anything else is
// for the Owner to sort out in Razorpay's dashboard.
function capturedOne(attempts: GatewayPayment[]): GatewayPayment {
  const captured = attempts.filter((attempt) => attempt.status === 'captured');
  if (captured.length === 0) {
    throw new AppError(
      409,
      'Razorpay holds no captured payment for this order any more: it may have been refunded in its dashboard. Look there, then resolve the problem.',
      'INVALID_STATUS',
    );
  }
  if (captured.length > 1) {
    throw new AppError(
      409,
      'Razorpay captured more than one payment for this order. Refund them in its dashboard, then resolve the problem.',
      'INVALID_STATUS',
    );
  }
  const [one] = captured as [GatewayPayment];
  if (one.currency !== 'INR') {
    throw new AppError(
      409,
      `Razorpay captured this in ${one.currency}. Refund it in its dashboard, then resolve the problem.`,
      'INVALID_STATUS',
    );
  }
  return one;
}

// An offline payment whose reference holds Razorpay's payment id, as a whole word: the Owner
// recorded this money by hand (HANDOFF's way out before piece 38). Refunding it now would pay
// the tenants back money the books count as theirs.
async function recordedByHand(
  tx: Prisma.TransactionClient,
  razorpayPaymentId: string,
): Promise<string | null> {
  const candidates = await tx.payment.findMany({
    where: { status: 'SUCCEEDED', reference: { contains: razorpayPaymentId } },
    select: { receiptNumber: true, reference: true },
    orderBy: { id: 'asc' },
  });
  const whole = new RegExp(`\\b${razorpayPaymentId}\\b`); // ids are letters, digits and _
  return candidates.find((row) => whole.test(row.reference!))?.receiptNumber ?? null;
}

async function requestInTransaction(
  tx: Prisma.TransactionClient,
  paymentId: string,
  leaseId: string,
  captured: GatewayPayment,
  claims: AccessTokenClaims,
  ip: string,
): Promise<string> {
  await lockLeaseForUpdate(tx, leaseId);
  // Again under the lock: the Owner may have resolved it meanwhile, or clicked twice.
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { captureProblem: true, captureResolvedAt: true },
  });
  if (!hasOpenCaptureProblem(payment)) {
    throw await notOpen(tx, payment);
  }
  const unfinished = await tx.razorpayRefund.findFirst({
    where: { paymentId, state: { in: [...UNFINISHED] } },
    select: { id: true },
  });
  if (unfinished !== null) {
    throw inProgress();
  }
  const receipt = await recordedByHand(tx, captured.id);
  if (receipt !== null) {
    throw new AppError(
      409,
      `${receipt} records this money by hand. Reverse that first if it was a mistake, or resolve this problem.`,
      'RECORDED_BY_HAND',
    );
  }

  const { id } = await tx.razorpayRefund.create({
    data: { paymentId, razorpayPaymentId: captured.id, amountPaise: captured.amountPaise },
    select: { id: true },
  });
  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'RAZORPAY_REFUND_REQUESTED',
    entityType: 'PAYMENT',
    entityId: paymentId,
    after: {
      state: 'REQUESTED',
      razorpayRefundRowId: id,
      razorpayPaymentId: captured.id,
      amountPaise: captured.amountPaise,
      captureProblem: payment.captureProblem,
    },
  });
  return id;
}

export async function refundCaptureProblem(
  paymentId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<CaptureProblemRefundResult> {
  const found = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: {
      razorpayOrderId: true,
      captureProblem: true,
      captureResolvedAt: true,
      invoice: { select: { leaseId: true } },
    },
  });
  if (found === null) {
    throw notFound('Payment');
  }
  if (!hasOpenCaptureProblem(found) || found.razorpayOrderId === null) {
    throw await notOpen(prisma, found); // a problem is only ever on an online payment
  }

  // Asked before any lock, as syncOrder: a lock would be held while Razorpay takes its time.
  // What it captured doesn't change; whether it's still ours to refund is checked under the lock.
  const captured = capturedOne(await razorpay.fetchOrderPayments(found.razorpayOrderId));

  let refundId: string;
  try {
    refundId = await prisma.$transaction((tx) =>
      requestInTransaction(tx, paymentId, found.invoice.leaseId, captured, claims, ip),
    );
  } catch (err) {
    // The check under the lock should always see the first one; the index is the backstop.
    if (uniqueViolationIndex(err) === ONE_CAPTURE_REFUND) {
      throw inProgress();
    }
    throw err;
  }

  const warnings = await sendRazorpayRefund(refundId, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
  });
  return {
    payment: await getPaymentItem(paymentId),
    razorpayRefund: (await readRazorpayRefundView(refundId)).view,
    warnings,
  };
}
