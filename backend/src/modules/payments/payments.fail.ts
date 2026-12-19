import type { Prisma } from '../../../generated/prisma/client.js';
import type { PaymentStatus } from '../../../generated/prisma/enums.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { lockPayment, type OnlinePayment } from './payments.reads.js';

// An online payment that didn't go through (piece 31b, ARCHITECTURE §3.3). Failing it gives
// the invoice back the amount it had reserved, and lease credit that had to wait for that
// amount is used at once.

export type FailOutcome =
  | { outcome: 'FAILED' }
  // Something else finished it first, usually a capture. Not an error: the poll will meet it.
  | { outcome: 'NOT_PENDING'; status: PaymentStatus };

// PENDING → FAILED. The caller has asked Razorpay and nothing was captured (or it's too old to
// keep waiting for). If the money does arrive later, applyCapturedPayment still accepts it.
export async function failPendingPayment(
  tx: Prisma.TransactionClient,
  paymentId: string,
  {
    reason,
    failureReason,
    actor,
  }: {
    reason: string; // for the audit row
    failureReason?: string | undefined; // what the payer reads, instead of an older reason
    actor: Actor;
  },
): Promise<FailOutcome> {
  const payment = await lockPayment(tx, paymentId);
  if (payment.status !== 'PENDING') {
    return { outcome: 'NOT_PENDING', status: payment.status };
  }
  const settings = await readBillingSettings(tx);
  await markFailed(tx, payment, {
    reason,
    // Unless the caller knows better, an older reason says more ("card declined") than ours
    // ("no payment was made").
    change: { failureReason: failureReason ?? payment.failureReason ?? reason },
    today: todayIn(settings.timezone, new Date()), // after the lock (§1 "Today")
    actor,
  });
  return { outcome: 'FAILED' };
}

// The writes, also for a capture that doesn't match its payment (applyCapturedPayment).
// PRECONDITION: the caller holds the Lease FOR UPDATE and read `payment` under it as PENDING
// or FAILED.
export async function markFailed(
  tx: Prisma.TransactionClient,
  payment: OnlinePayment,
  entry: {
    reason: string; // for the audit row
    change: { failureReason: string } | { captureProblem: string };
    today: Date;
    actor: Actor;
  },
): Promise<void> {
  const { leaseId } = payment.invoice;
  await tx.payment.update({
    where: { id: payment.id },
    data: { status: 'FAILED', ...entry.change },
  });
  // Only a PENDING payment had reserved anything, so only then is there room for credit.
  const credit =
    payment.status === 'PENDING'
      ? await applyLeaseCredit(tx, leaseId, { today: entry.today })
      : null;
  await recordAudit(tx, {
    ...entry.actor,
    action: 'PAYMENT_FAILED',
    entityType: 'PAYMENT',
    entityId: payment.id,
    reason: entry.reason,
    before: { status: payment.status, failureReason: payment.failureReason },
    after: {
      status: 'FAILED',
      ...entry.change,
      leaseId,
      invoiceId: payment.invoice.id,
      invoiceNumber: payment.invoice.number,
      amountPaise: payment.amountPaise,
      // The ledger rows this caused (SPEC rule 8).
      creditApplied: credit?.applied ?? [],
      creditSweep: credit?.sweep ?? null,
    },
  });
}
