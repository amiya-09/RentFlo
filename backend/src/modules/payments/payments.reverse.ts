import type { Prisma } from '../../../generated/prisma/client.js';
import type { PaymentMethod, PaymentStatus } from '../../../generated/prisma/enums.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import {
  applyLeaseCredit,
  type AppliedCredit,
  type CreditOutcome,
} from '../credit/credit.apply.js';
import { getInvoice } from '../invoices/invoices.service.js';
import type { InvoiceDetail } from '../invoices/invoices.views.js';
import { undoDeduction, type DepositEntry } from '../deposits/deposits.ledger.js';
import { assertInSettlement } from '../deposits/deposits.status.js';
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
      "An online payment can't be reversed: the money arrived, so it has to be refunded.",
      'NOT_REVERSIBLE',
    );
  }
  if (payment.status !== 'SUCCEEDED') {
    throw alreadyReversed(payment);
  }
}

// The credit this payment created has been used, so taking it back would leave less than
// nothing. No silent cascade: the message says where the credit went. Piece 28 adds
// transfers here.
// - It paid an invoice: reversing that CREDIT payment first makes this reversal possible.
// - It was refunded (piece 27c): reversing that refund does too, but only if the refund was
//   entered wrongly or bounced. Money that really left stays recorded; the tenants owe it
//   back, which is a charge (ARCHITECTURE §2.7).
//   Both newest first, until the gap is covered.
// - It was swept into the deposit when or after the lease ended: that has no reversal, so the
//   deposit's settlement is where the Owner corrects it (piece 27).
async function creditSpent(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { id: string; receiptNumber: string | null },
  gapPaise: number,
): Promise<AppError> {
  // Only an overpayment's credit can be missing: reversing a CREDIT payment gives some back.
  const source = await tx.creditTransaction.findUniqueOrThrow({
    where: { paymentId_type: { paymentId: payment.id, type: 'OVERPAYMENT' } },
    select: { id: true },
  });
  // A sweep takes everything there is, so nothing used after the first one since this payment
  // can have been its credit.
  const sweep = await tx.creditTransaction.findFirst({
    where: { leaseId, type: 'SETTLEMENT_TRANSFER', id: { gt: source.id } },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  const uses = await tx.payment.findMany({
    where: {
      method: 'CREDIT',
      status: 'SUCCEEDED',
      invoice: { leaseId },
      // With a sweep: only what paid invoices between this payment and that sweep.
      ...(sweep === null
        ? {}
        : {
            creditTransactions: {
              some: { type: 'APPLIED', id: { gt: source.id, lt: sweep.id } },
            },
          }),
    },
    select: { id: true, amountPaise: true, invoice: { select: { number: true } } },
    orderBy: { id: 'desc' },
  });
  // A credit refund needs a SETTLED deposit or none, so it never comes before a sweep: with a
  // sweep, none can have paid out this payment's credit.
  const refunds =
    sweep !== null
      ? []
      : await tx.creditTransaction.findMany({
          where: { leaseId, type: 'REFUND', id: { gt: source.id }, reversedBy: { is: null } },
          select: { id: true, amountPaise: true, number: true },
        });
  // One list, newest first. Payment and ledger ids are both UUIDv7, so their order is the
  // order they were written in.
  const spent = [
    ...uses.map((use) => ({
      id: use.id,
      amountPaise: use.amountPaise,
      label: `${formatRupees(use.amountPaise)} credit on ${use.invoice.number}`,
      refund: false,
    })),
    ...refunds.map((refund) => ({
      id: refund.id,
      amountPaise: -refund.amountPaise, // stored negative
      label: `refund ${refund.number!} (${formatRupees(-refund.amountPaise)})`,
      refund: true,
    })),
  ].sort((a, b) => (a.id < b.id ? 1 : -1));
  const onInvoices: string[] = [];
  let namesRefund = false;
  let missingPaise = gapPaise;
  for (const use of spent) {
    if (missingPaise <= 0) {
      break;
    }
    onInvoices.push(use.label);
    namesRefund ||= use.refund;
    missingPaise -= use.amountPaise;
  }

  const gap = `${formatRupees(gapPaise)} of the credit from ${nameOf(payment)}`;
  // What no invoice accounts for went into the deposit, perhaps in one sweep with other credit.
  const settled =
    "was moved into the deposit because the lease ended, so this payment can't be reversed. Correct it in the deposit settlement.";
  const refundNote = namesRefund
    ? ' Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back.'
    : '';
  let message = `${gap} has been used. First reverse: ${onInvoices.join(', ')}.${refundNote}`;
  if (missingPaise > 0) {
    message =
      onInvoices.length === 0
        ? `${gap} ${settled}`
        : `${gap} has been used: ${onInvoices.join(', ')}, and ${formatRupees(missingPaise)} ${settled}`;
  }
  return new AppError(409, message, 'CREDIT_SPENT');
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
  // A deduction (piece 27b) puts its money back into the deposit, which must still be open.
  const { deposit: leaseDeposit } = payment.invoice.lease;
  if (payment.method === 'DEPOSIT_ADJUSTMENT') {
    if (leaseDeposit === null) {
      throw new AppError(
        409,
        'This lease has no deposit to undo a deduction from.',
        'INVALID_STATUS',
      );
    }
    assertInSettlement(leaseDeposit.status, "its deductions can't be undone");
  }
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

  // A deduction: the deposit gets the money back, so it can pay something else or be refunded.
  let deduction: DepositEntry | null = null;
  if (payment.method === 'DEPOSIT_ADJUSTMENT' && leaseDeposit !== null) {
    deduction = await undoDeduction(tx, {
      depositId: leaseDeposit.id,
      paymentId,
      amountPaise: payment.amountPaise,
      reason,
      occurredOn: today,
    });
  }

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
  // On an ended lease it isn't swept into the deposit either, for the same reason.
  // A deduction is left the same way: the Owner is correcting the settlement, and waiting credit
  // paying the invoice again at once would undo the correction.
  const outcome: CreditOutcome =
    payment.method === 'CREDIT' || payment.method === 'DEPOSIT_ADJUSTMENT'
      ? { applied: [], balancePaise, sweptPaise: 0, sweep: null }
      : await applyLeaseCredit(tx, leaseId, { today });
  const { sweep, ...credit } = outcome;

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
      // The ledger rows this caused (SPEC rule 8): the deposit REVERSAL or DEDUCTION_REVERSAL,
      // the credit REVERSAL or APPLIED_REVERSAL, the APPLIED rows and both rows of a sweep.
      deposit,
      deduction,
      creditChangePaise: changePaise,
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  return { invoiceId: invoice.id, credit: { changePaise, ...credit } };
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
