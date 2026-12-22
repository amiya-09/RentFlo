import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import type { ResolveCaptureProblemBody } from './payments.schemas.js';
import { getPaymentItem, openCaptureProblem } from './payments.service.js';
import type { PaymentListItem } from './payments.views.js';

// POST /payments/:id/resolve-capture-problem (piece 34a; ARCHITECTURE §3.3): the Owner has dealt
// with a capture that didn't match its payment, by recording the money by hand or refunding it
// in the Razorpay dashboard, and says which.
//
// It moves no money and takes nothing back: the payment stays FAILED and keeps its
// captureProblem. That's on purpose. The flag is what stops every later report from being
// applied, and after "I recorded it by hand" applying one would count the money twice.

export async function resolveCaptureProblem(
  paymentId: string,
  { note }: ResolveCaptureProblemBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ payment: PaymentListItem }> {
  await prisma.$transaction(async (tx) => {
    // The Lease lock first (piece 38c), as a refund of this problem takes it: so a refund being
    // requested right now is seen below, never resolved past. Resolving is final, and with the
    // money then recorded by hand it would count twice.
    const target = await tx.payment.findUnique({
      where: { id: paymentId },
      select: { invoice: { select: { leaseId: true } } },
    });
    if (target === null) {
      throw notFound('Payment');
    }
    await lockLeaseForUpdate(tx, target.invoice.leaseId);
    const unfinished = await tx.razorpayRefund.findFirst({
      where: { paymentId, state: { in: ['REQUESTED', 'PENDING'] } },
      select: { amountPaise: true },
    });
    if (unfinished !== null) {
      throw new AppError(
        409,
        `${formatRupees(unfinished.amountPaise)} of this is on its way back through Razorpay. Wait for it, or check it: processed, it resolves this problem itself.`,
        'REFUND_IN_PROGRESS',
      );
    }

    const captureResolvedAt = new Date();
    // The whole check is in the WHERE as well: a second click at the same moment waits for the
    // lock, finds the problem resolved and changes nothing.
    const { count } = await tx.payment.updateMany({
      where: { id: paymentId, ...openCaptureProblem },
      data: { captureResolvedAt, captureResolutionNote: note },
    });
    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
      select: {
        captureProblem: true,
        captureResolvedAt: true,
        invoice: { select: { id: true, number: true, leaseId: true } },
      },
    });
    if (payment === null) {
      throw notFound('Payment');
    }
    if (count === 0) {
      const { timezone } = await readBillingSettings(tx);
      throw new AppError(
        409,
        payment.captureResolvedAt === null
          ? 'This payment has no capture problem.'
          : `This was already resolved on ${toDateOnly(todayIn(timezone, payment.captureResolvedAt))}.`,
        'INVALID_STATUS',
      );
    }
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      ip,
      action: 'CAPTURE_PROBLEM_RESOLVED',
      entityType: 'PAYMENT',
      entityId: paymentId,
      reason: note,
      before: { captureResolvedAt: null },
      after: {
        captureResolvedAt: captureResolvedAt.toISOString(),
        captureProblem: payment.captureProblem,
        leaseId: payment.invoice.leaseId,
        invoiceId: payment.invoice.id,
        invoiceNumber: payment.invoice.number,
      },
    });
  });
  return { payment: await getPaymentItem(paymentId) };
}
