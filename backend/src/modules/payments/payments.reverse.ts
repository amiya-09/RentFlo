import type { Prisma } from '../../../generated/prisma/client.js';
import type { PaymentMethod, PaymentStatus } from '../../../generated/prisma/enums.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { applyLeaseCredit, type AppliedCredit } from '../credit/credit.apply.js';
import { getInvoice } from '../invoices/invoices.service.js';
import type { InvoiceDetail } from '../invoices/invoices.views.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { readReversal } from './payments.reads.js';
import { creditReversalFor, isReversibleMethod, type ReversibleMethod } from './payments.rules.js';
import type { ReversePaymentBody } from './payments.schemas.js';
import { getPaymentItem } from './payments.service.js';
import { unpayInvoice } from './payments.settle.js';
import type { PaymentListItem } from './payments.views.js';

// POST /payments/:id/reverse (piece 25c; ARCHITECTURE §2.7, §3.3): undoes an entry that was
// wrong. Nothing is deleted: the payment stays, marked REVERSED with the reason, and every
// ledger row it caused gets an opposite one.

export interface ReversePaymentResult {
  payment: PaymentListItem;
  invoice: InvoiceDetail;
  // changePaise: what the reversal itself did to the lease's credit. Negative: an
  // overpayment's credit was taken back. Positive: credit that had paid this invoice is on
  // the lease again. `applied` is the waiting credit an offline reversal then used.
  credit: AppliedCredit & { changePaise: number };
}

// What we call the payment in messages. Credit payments have no receipt.
function nameOf(payment: { receiptNumber: string | null }): string {
  return payment.receiptNumber ?? 'This credit payment';
}

function alreadyReversed(payment: { receiptNumber: string | null }): AppError {
  return new AppError(409, `${nameOf(payment)} is already reversed.`, 'INVALID_STATUS');
}

// An assertion function: `asserts payment is …` tells TypeScript that if this returns at all
// (it throws otherwise), the payment has the narrower type from here on. So below the call
// `payment.method` can only be a ReversibleMethod, and creditReversalFor, which accepts
// nothing else, wouldn't compile if the call were removed.
function assertReversible<
  T extends { method: PaymentMethod; status: PaymentStatus; receiptNumber: string | null },
>(payment: T): asserts payment is T & { method: ReversibleMethod } {
  if (!isReversibleMethod(payment.method)) {
    throw new AppError(
      409,
      payment.method === 'RAZORPAY'
        ? "An online payment can't be reversed: the money arrived, so it has to be refunded."
        : "A deposit adjustment can't be reversed here: it's part of the deposit's settlement.",
      'NOT_REVERSIBLE',
    );
  }
  if (payment.status !== 'SUCCEEDED') {
    throw alreadyReversed(payment);
  }
}

// The credit this payment created has been used, so taking it back would leave less than
// nothing. No silent cascade: the message names what to reverse first, newest first, until
// the gap is covered.
async function creditSpent(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { receiptNumber: string | null },
  gapPaise: number,
): Promise<AppError> {
  const uses = await tx.payment.findMany({
    where: { method: 'CREDIT', status: 'SUCCEEDED', invoice: { leaseId } },
    select: { amountPaise: true, invoice: { select: { number: true } } },
    orderBy: { id: 'desc' },
  });
  const toReverse: string[] = [];
  let coveredPaise = 0;
  for (const use of uses) {
    if (coveredPaise >= gapPaise) {
      break;
    }
    toReverse.push(`${formatRupees(use.amountPaise)} credit on ${use.invoice.number}`);
    coveredPaise += use.amountPaise;
  }
  return new AppError(
    409,
    `${formatRupees(gapPaise)} of the credit from ${nameOf(payment)} has been used. First reverse: ${toReverse.join(', ')}.`,
    'CREDIT_SPENT',
  );
}

async function reverseInTransaction(
  tx: Prisma.TransactionClient,
  paymentId: string,
  reason: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ invoiceId: string; credit: ReversePaymentResult['credit'] }> {
  // Unlocked: only to learn which lease to lock. A payment never moves to another invoice.
  const target = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { invoice: { select: { leaseId: true } } },
  });
  if (!target) {
    throw notFound('Payment');
  }
  const { leaseId } = target.invoice;
  // No Tenant lock, unlike recording one: nothing here writes a tenant reference, so no
  // foreign key reaches for a Tenant row.
  await lockLeaseForUpdate(tx, leaseId);

  const payment = await readReversal(tx, paymentId);
  assertReversible(payment);
  // The invoice is owed again, so "an archived tenant owes nothing" needs the same check as
  // a new charge.
  await assertNoArchivedMember(tx, leaseId, { action: 'reversing this payment' });
  const { invoice } = payment;
  const creditRow = creditReversalFor(payment);
  const changePaise = creditRow?.amountPaise ?? 0;
  const balancePaise = invoice.lease.creditBalancePaise + changePaise;
  if (balancePaise < 0) {
    throw await creditSpent(tx, leaseId, payment, -balancePaise);
  }

  const settings = await readBillingSettings(tx);
  const now = new Date();
  const today = todayIn(settings.timezone, now); // after the lock (§1 "Today")

  // Only if it's still SUCCEEDED, checked by the UPDATE itself: a plain payment's second
  // reversal has no ledger row, so no unique index or CHECK would stop it lowering the
  // invoice twice. The Lease lock already prevents that; this is the guard in the database.
  const { count } = await tx.payment.updateMany({
    where: { id: paymentId, status: 'SUCCEEDED' },
    data: { status: 'REVERSED', reversedAt: now, reversalReason: reason },
  });
  if (count === 0) {
    throw alreadyReversed(payment);
  }

  // A payment that was all credit never touched its invoice, which may be VOID by now.
  const deposit =
    payment.appliedPaise === 0
      ? null
      : await unpayInvoice(
          tx,
          { ...invoice, leaseId },
          { id: paymentId, appliedPaise: payment.appliedPaise, occurredOn: today, reason },
        );

  if (creditRow !== null) {
    await tx.creditTransaction.create({
      data: { leaseId, ...creditRow, paymentId, reason, occurredOn: today },
    });
    await tx.lease.update({
      where: { id: leaseId },
      data: { creditBalancePaise: { increment: changePaise } },
    });
  }

  // After an offline reversal the invoice is owed again, so waiting credit may pay it. NOT
  // after a CREDIT one: that credit would pay the same invoice back at once, and the
  // reversal would have done nothing. It waits on the lease, so the Owner can reverse the
  // payment it came from; failing that, the next invoice issued uses it (§2.7).
  const applied: AppliedCredit =
    payment.method === 'CREDIT'
      ? { applied: [], balancePaise }
      : await applyLeaseCredit(tx, leaseId, { today });

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'PAYMENT_REVERSED',
    entityType: 'PAYMENT',
    entityId: paymentId,
    reason,
    before: { status: 'SUCCEEDED', invoicePaidPaise: invoice.paidPaise },
    after: {
      status: 'REVERSED',
      // As the reversal left it; credit applied to it afterwards is in creditApplied.
      invoicePaidPaise: invoice.paidPaise - payment.appliedPaise,
      receiptNumber: payment.receiptNumber,
      leaseId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      method: payment.method,
      amountPaise: payment.amountPaise,
      appliedPaise: payment.appliedPaise,
      // The ledger rows this caused (SPEC rule 8): the deposit REVERSAL, the credit REVERSAL
      // or APPLIED_REVERSAL, and the APPLIED rows.
      deposit,
      creditChangePaise: changePaise,
      creditApplied: applied.applied,
    },
  });
  return { invoiceId: invoice.id, credit: { changePaise, ...applied } };
}

export async function reversePayment(
  paymentId: string,
  body: ReversePaymentBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ReversePaymentResult> {
  const { invoiceId, credit } = await prisma.$transaction((tx) =>
    reverseInTransaction(tx, paymentId, body.reason, claims, ip),
  );
  return {
    payment: await getPaymentItem(paymentId),
    invoice: await getInvoice(invoiceId),
    credit,
  };
}
