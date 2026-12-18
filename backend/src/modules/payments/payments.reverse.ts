import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositStatus,
  PaymentMethod,
  PaymentStatus,
} from '../../../generated/prisma/enums.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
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
import { returnSweep, type SweepReturn } from '../credit/credit.sweep.js';
import { undoDeduction, type DepositEntry } from '../deposits/deposits.ledger.js';
import { assertInSettlement } from '../deposits/deposits.status.js';
import { lockLeaseChain, renewalStartOf } from '../leases/leases.chain.js';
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

const REFUND_NOTE =
  ' Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back.';

// Where the credit this payment created went, when taking it back would leave less than
// nothing. Newest first, until the gap is covered (pieces 25c to 27d):
// - CREDIT payments on invoices: reversing one first makes this reversal possible.
// - Credit refunds (27c): reversing one does too, but only if it was entered wrongly or
//   bounced. Money that really left stays recorded; the tenants owe it back, which is a charge.
// - What neither accounts for was swept into the deposit when or after the lease ended, or
//   moved to the renewal when it was activated (piece 28c). Both take everything there is, so
//   nothing used after the first one since this payment can have been its credit. A lease has
//   one or the other, never both: a renewed lease isn't ended by `end`.
interface SpentCredit {
  named: string[];
  namesRefund: boolean;
  sweptPaise: number; // what the uses don't account for: it went with the sweep or the transfer
  renewalStart: Date | null; // set when that was a transfer to the renewal starting then
}

async function traceSpentCredit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { id: string },
  gapPaise: number,
): Promise<SpentCredit> {
  // Only an overpayment's credit can be missing: reversing a CREDIT payment gives some back.
  const source = await tx.creditTransaction.findUniqueOrThrow({
    where: { paymentId_type: { paymentId: payment.id, type: 'OVERPAYMENT' } },
    select: { id: true },
  });
  const sweep = await tx.creditTransaction.findFirst({
    where: {
      leaseId,
      type: { in: ['SETTLEMENT_TRANSFER', 'TRANSFER_OUT'] },
      id: { gt: source.id },
    },
    select: { id: true, type: true },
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
  const named: string[] = [];
  let namesRefund = false;
  let missingPaise = gapPaise;
  for (const use of spent) {
    if (missingPaise <= 0) {
      break;
    }
    named.push(use.label);
    namesRefund ||= use.refund;
    missingPaise -= use.amountPaise;
  }
  const renewalStart = sweep?.type === 'TRANSFER_OUT' ? await renewalStartOf(tx, leaseId) : null;
  return { named, namesRefund, sweptPaise: Math.max(0, missingPaise), renewalStart };
}

// The credit was used, and this reversal can't take back what was used for it. (What was
// swept into a deposit still being settled it takes back itself, so that part only appears
// here beside something to reverse first.)
function creditSpent(
  payment: { receiptNumber: string | null },
  gapPaise: number,
  { named, namesRefund, sweptPaise, renewalStart }: SpentCredit,
  depositStatus: DepositStatus | null,
): AppError {
  const gap = `${formatRupees(gapPaise)} of the credit from ${nameOf(payment)}`;
  const swept = formatRupees(sweptPaise);
  // Moved to the renewal (piece 28c): that can't be undone here, so reversing what it paid
  // first wouldn't help either. The renewal is where the tenants owe it now.
  if (renewalStart !== null && sweptPaise > 0) {
    const moved = `moved to the renewal (from ${toDateOnly(renewalStart)}) when it was activated, so this payment can't be reversed. If the money never arrived, raise a charge on the renewal for it.`;
    const message =
      named.length === 0
        ? `${gap} ${moved}`
        : `${gap} has been used: ${named.join(', ')}, and ${swept} ${moved}`;
    return new AppError(409, message, 'CREDIT_SPENT');
  }
  const settling = depositStatus === 'IN_SETTLEMENT';
  const final =
    "was moved into the deposit, which is SETTLED, so this payment can't be reversed: the settlement is final.";
  const note = namesRefund ? REFUND_NOTE : '';
  let message: string;
  if (sweptPaise === 0) {
    message = `${gap} has been used. First reverse: ${named.join(', ')}.${note}`;
  } else if (named.length === 0) {
    message = `${gap} ${final}`;
  } else if (settling) {
    message = `${gap} has been used: ${named.join(', ')}, and ${swept} was moved into the deposit. First reverse: ${named.join(', ')}. This reversal then takes the ${swept} back from the deposit.${note}`;
  } else {
    message = `${gap} has been used: ${named.join(', ')}, and ${swept} ${final}`;
  }
  return new AppError(409, message, 'CREDIT_SPENT');
}

// What the deposit held right after a row: the amount a RELEASE lowered it to, since a
// release leaves exactly the new required amount (piece 28e).
async function balanceAfter(
  tx: Prisma.TransactionClient,
  depositId: string,
  rowId: string,
): Promise<number> {
  const sum = await tx.depositTransaction.aggregate({
    where: { depositId, id: { lte: rowId } }, // UUIDv7: the rows up to it, in order
    _sum: { amountPaise: true },
  });
  return sum._sum.amountPaise ?? 0;
}

// This reversal takes money out of a deposit (a wrong deposit payment, or swept credit going
// back), and the deposit no longer holds it. Newest first, until the gap is covered:
// - While it's being settled, it paid invoices or was refunded: those are undone first
//   (piece 27d).
// - It was RELEASEd to credit when the deposit was lowered (piece 28e), on a live lease or
//   before this one ended. A release can't be undone (raising the deposit again bills it), so
//   then the payment can't be reversed, and undoing the others first wouldn't help either.
//   On a live lease nothing else takes money out, so a release is the only cause there.
async function depositSpent(
  tx: Prisma.TransactionClient,
  depositId: string,
  payment: { receiptNumber: string | null },
  gapPaise: number,
): Promise<AppError> {
  const rows = await tx.depositTransaction.findMany({
    where: {
      depositId,
      OR: [
        { type: 'DEDUCTION', payment: { status: 'SUCCEEDED' } },
        { type: 'REFUND', reversedBy: { is: null } },
        { type: 'RELEASE' },
      ],
    },
    select: {
      id: true,
      type: true,
      amountPaise: true,
      number: true,
      payment: { select: { invoice: { select: { number: true } } } },
    },
    orderBy: { id: 'desc' },
  });
  const named: string[] = [];
  const releasedTo: number[] = []; // newest first, as walked
  let namesRefund = false;
  let missingPaise = gapPaise;
  for (const row of rows) {
    if (missingPaise <= 0) {
      break;
    }
    const amount = formatRupees(-row.amountPaise); // stored negative
    if (row.type === 'RELEASE') {
      releasedTo.push(await balanceAfter(tx, depositId, row.id));
    } else {
      named.push(
        row.type === 'REFUND'
          ? `refund ${row.number!} (${amount})`
          : `${amount} deducted for ${row.payment!.invoice.number}`,
      );
      namesRefund ||= row.type === 'REFUND';
    }
    missingPaise += row.amountPaise;
  }
  const gap = `${formatRupees(gapPaise)} of what ${nameOf(payment)} put into the deposit`;
  if (releasedTo.length > 0) {
    const lowered = releasedTo
      .reverse()
      .map((paise) => formatRupees(paise))
      .join(' and then to ');
    const released = `released to credit when the deposit was lowered to ${lowered}, so this payment can't be reversed. If it never arrived, raise a charge for it.`;
    return new AppError(
      409,
      named.length === 0
        ? `${gap} was ${released}`
        : `${gap} has left it: ${named.join(', ')}, and some was ${released}`,
      'DEPOSIT_SPENT',
    );
  }
  return new AppError(
    409,
    `${gap} has left it. First reverse: ${named.join(', ')}.${namesRefund ? REFUND_NOTE : ''}`,
    'DEPOSIT_SPENT',
  );
}

// A deposit invoice that a deposit change CLOSED on a live lease (piece 28e). The new amount
// was billed from what its payments had put into the deposit, so undoing one would leave the
// tenants owing money no invoice asks for. (Closed by `end` instead, the deposit is being
// settled, and piece 27d's rule applies; by a renewal, it's SETTLED and moved.)
function closedByChange(
  invoice: { number: string; closedAt: Date | null },
  payment: { receiptNumber: string | null },
  timeZone: string,
): AppError {
  const on =
    invoice.closedAt === null ? '' : ` on ${toDateOnly(todayIn(timeZone, invoice.closedAt))}`;
  return new AppError(
    409,
    `${invoice.number} was closed${on}, when the deposit was changed, so its payments can't be reversed: the new amount was billed from what they had paid. If ${nameOf(payment)} never arrived, raise a charge for it.`,
    'INVALID_STATUS',
  );
}

async function reverseInTransaction(
  tx: Prisma.TransactionClient,
  paymentId: string,
  reason: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ invoiceId: string; credit: ReversePaymentResult['credit'] }> {
  // Unlocked: only to learn which leases to lock. A payment never moves to another invoice,
  // and a deduction never to another deposit.
  const target = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      invoice: { select: { leaseId: true } },
      depositTransactions: {
        where: { type: 'DEDUCTION' },
        select: { deposit: { select: { leaseId: true } } },
      },
    },
  });
  if (!target) {
    throw notFound('Payment');
  }
  const { leaseId } = target.invoice;
  // A deduction on an older lease's invoice (piece 28c) also writes the renewal's deposit, so
  // both leases, oldest first (§1 "Two or more leases"). The invoice's lease is the older:
  // a deposit only pays its own lease and the ones it renews. The leases between them, if
  // any, are neither read nor written.
  const depositLeaseId = target.depositTransactions[0]?.deposit.leaseId ?? leaseId;
  // No Tenant lock, unlike recording one: nothing here writes a tenant reference, so no
  // foreign key reaches for a Tenant row.
  await lockLeaseChain(tx, depositLeaseId === leaseId ? [leaseId] : [leaseId, depositLeaseId]);

  const payment = await readReversal(tx, paymentId);
  assertReversible(payment);
  // A deduction (piece 27b) puts its money back into the deposit it came from, which must
  // still be open.
  const { deposit: leaseDeposit } = payment.invoice.lease;
  const deductedFrom = payment.depositTransactions[0]?.deposit ?? null;
  if (payment.method === 'DEPOSIT_ADJUSTMENT') {
    if (deductedFrom === null) {
      throw new AppError(
        409,
        'This lease has no deposit to undo a deduction from.',
        'INVALID_STATUS',
      );
    }
    assertInSettlement(deductedFrom.status, "its deductions can't be undone");
  }
  // The invoice is owed again, so "an archived tenant owes nothing" needs the same check as
  // a new charge.
  await assertNoArchivedMember(tx, leaseId, { action: 'reversing this payment' });
  const { invoice } = payment;
  const settings = await readBillingSettings(tx);
  const now = new Date();
  const today = todayIn(settings.timezone, now); // after the lock (§1 "Today")
  const collecting = leaseDeposit?.status === 'PENDING' || leaseDeposit?.status === 'HELD';
  if (invoice.status === 'CLOSED' && collecting && payment.appliedPaise > 0) {
    throw closedByChange(invoice, payment, settings.timezone);
  }
  const creditRow = creditReversalFor(payment);
  const changePaise = creditRow?.amountPaise ?? 0;
  const settling = leaseDeposit?.status === 'IN_SETTLEMENT';
  // Swept credit this reversal takes back from a deposit being settled (piece 27d).
  let returnPaise = 0;
  if (invoice.lease.creditBalancePaise + changePaise < 0) {
    const gapPaise = -(invoice.lease.creditBalancePaise + changePaise);
    const trace = await traceSpentCredit(tx, leaseId, payment, gapPaise);
    if (trace.named.length > 0 || !settling) {
      throw creditSpent(payment, gapPaise, trace, leaseDeposit?.status ?? null);
    }
    returnPaise = trace.sweptPaise;
  }
  const balancePaise = invoice.lease.creditBalancePaise + returnPaise + changePaise;

  // What leaves the deposit: a wrong deposit payment, and (while it's being settled) swept
  // credit going back. It must still be there. Being settled, it may have paid invoices or
  // been refunded, which are undone first; collected or settled, part may have been released
  // to credit by a deposit change (piece 28e), which can't be. (A SETTLED one is refused by
  // unpayInvoice: the settlement is final.)
  const fromDepositPaise = (invoice.type === 'DEPOSIT' ? payment.appliedPaise : 0) + returnPaise;
  const holding = leaseDeposit !== null && leaseDeposit.status !== 'SETTLED' ? leaseDeposit : null;
  if (holding !== null && fromDepositPaise > holding.balancePaise) {
    throw await depositSpent(tx, holding.id, payment, fromDepositPaise - holding.balancePaise);
  }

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
  if (payment.method === 'DEPOSIT_ADJUSTMENT' && deductedFrom !== null) {
    deduction = await undoDeduction(tx, {
      depositId: deductedFrom.id,
      paymentId,
      amountPaise: payment.amountPaise,
      reason,
      occurredOn: today,
    });
  }

  // Before the credit row below takes it off the lease: the deposit gives it back first.
  let creditReturn: SweepReturn | null = null;
  if (returnPaise > 0 && leaseDeposit !== null) {
    creditReturn = await returnSweep(tx, {
      leaseId,
      depositId: leaseDeposit.id,
      paymentId,
      amountPaise: returnPaise,
      reason,
      today,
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
      creditReturn, // CREDIT_RETURN and SETTLEMENT_RETURN, when swept credit went back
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
