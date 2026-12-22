import type { Prisma } from '../../../generated/prisma/client.js';
import type { RazorpayRefundState } from '../../../generated/prisma/enums.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { todayIn } from '../../lib/dates.js';
import { applyLeaseCredit, type CreditApplication } from '../credit/credit.apply.js';
import { CREDIT_SIGN } from '../credit/credit.transfer.js';
import { undoRefund, type DepositEntry } from '../deposits/deposits.ledger.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';

// What Razorpay did with a refund we asked for (piece 38a; ARCHITECTURE §5 "Refunds through
// Razorpay"). The request itself, the webhook and the poll all end here, so only the first
// report changes anything, whichever path brings it.
//
// The refund is already in our books: a REFUND row, written before Razorpay was asked. So
// "processed" only records it, and "failed" undoes it, with the rows 27c has for a refund that
// never arrived. The payment it went through is never touched, so nothing has to be applied
// again.

// One member per status, so each `if (report.status === …)` narrows to exactly one of them.
// With a single `'pending' | 'processed'` member, ruling out both would still leave it in the
// union, and TypeScript wouldn't let the code read `reason` afterwards.
export type RefundReport =
  | { status: 'pending'; razorpayRefundId: string }
  | { status: 'processed'; razorpayRefundId: string }
  // Refused when asked (no rfnd_… then), or failed later.
  | { status: 'failed'; razorpayRefundId: string | null; reason: string };

export type FinishOutcome =
  | { outcome: 'PENDING' | 'PROCESSED' | 'FAILED' | 'UNCHANGED' }
  // A report that can't be true of this row: written nowhere, for somebody to look at.
  | { outcome: 'CONFLICT'; problem: string };

const UNCHANGED: FinishOutcome = { outcome: 'UNCHANGED' };

// Which states a report may move a refund from. FAILED is final: our books undid it, and a
// refund is sent once at most. PROCESSED can still fail: Razorpay's FAQ lists a final
// "Reversed", and then the money is back in our balance.
const MOVES_FROM: Record<RefundReport['status'], RazorpayRefundState[]> = {
  pending: ['REQUESTED'],
  processed: ['REQUESTED', 'PENDING'],
  failed: ['REQUESTED', 'PENDING', 'PROCESSED'],
};

// The lease whose lock covers this refund's money: the deposit's lease, the lease whose credit
// it was, or (a capture problem) the lease of the payment. Read unlocked: none of these ever
// changes.
async function leaseOf(tx: Prisma.TransactionClient, refundId: string): Promise<string> {
  const row = await tx.razorpayRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      depositRefund: { select: { deposit: { select: { leaseId: true } } } },
      creditRefund: { select: { leaseId: true } },
      payment: { select: { invoice: { select: { leaseId: true } } } },
    },
  });
  return (
    row.depositRefund?.deposit.leaseId ?? row.creditRefund?.leaseId ?? row.payment.invoice.leaseId
  );
}

async function readLocked(tx: Prisma.TransactionClient, refundId: string) {
  return tx.razorpayRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      id: true,
      state: true,
      amountPaise: true,
      paymentId: true,
      razorpayRefundId: true,
      depositRefund: {
        select: {
          id: true,
          number: true,
          depositId: true,
          deposit: { select: { leaseId: true, status: true, balancePaise: true } },
        },
      },
      creditRefund: { select: { id: true, number: true, leaseId: true } },
      payment: { select: { captureProblem: true, captureResolvedAt: true } },
    },
  });
}

type LockedRefund = Awaited<ReturnType<typeof readLocked>>;

// Where the audit row goes: where the refund was written, as 27c's refunds.
function auditTarget(
  refund: LockedRefund,
): Pick<Prisma.AuditLogUncheckedCreateInput, 'entityType' | 'entityId'> {
  if (refund.depositRefund !== null) {
    return { entityType: 'DEPOSIT', entityId: refund.depositRefund.depositId };
  }
  if (refund.creditRefund !== null) {
    return { entityType: 'LEASE', entityId: refund.creditRefund.leaseId };
  }
  return { entityType: 'PAYMENT', entityId: refund.paymentId };
}

// The rows a failure wrote, for the audit row (SPEC rule 8).
type Undone =
  | { kind: 'DEPOSIT'; refundReversal: DepositEntry }
  | { kind: 'CREDIT'; creditTransactionId: string; type: 'REFUND_REVERSAL' | 'REFUND_RETURN' }
  | { kind: 'NOTHING' }; // a capture problem: its money was never in our books

// Razorpay's words end a sentence of ours, and its descriptions don't always end in a full stop.
export function withFullStop(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// Puts the money back where the refund took it from. The reason is the app's own wording with
// Razorpay's, never anything a person typed.
async function undo(
  tx: Prisma.TransactionClient,
  refund: LockedRefund,
  reason: string,
  today: Date,
): Promise<{ undone: Undone; creditApplied: CreditApplication[] }> {
  const amountPaise = refund.amountPaise;
  const note = `Razorpay couldn't send it: ${withFullStop(reason)}`;
  const { depositRefund, creditRefund } = refund;

  // A deposit still being settled takes it back, as 27c's reversal does.
  if (depositRefund !== null && depositRefund.deposit.status === 'IN_SETTLEMENT') {
    const refundReversal = await undoRefund(tx, {
      depositId: depositRefund.depositId,
      reversesId: depositRefund.id,
      amountPaise,
      reason: note,
      occurredOn: today,
    });
    return { undone: { kind: 'DEPOSIT', refundReversal }, creditApplied: [] };
  }

  // Credit, or a deposit SETTLED since: the money is the lease's credit again. Never back into
  // a finished settlement, which must hold ₹0 (Deposit_settled). It pays what the lease still
  // owes, and the rest waits to be refunded (creditToRefund lists it).
  let leaseId: string;
  let row: { id: string };
  let type: 'REFUND_REVERSAL' | 'REFUND_RETURN';
  if (creditRefund !== null) {
    leaseId = creditRefund.leaseId;
    type = 'REFUND_REVERSAL';
    row = await tx.creditTransaction.create({
      data: {
        leaseId,
        type,
        amountPaise: CREDIT_SIGN.REFUND_REVERSAL * amountPaise,
        reversesId: creditRefund.id,
        reason: note,
        occurredOn: today,
      },
      select: { id: true },
    });
  } else if (depositRefund !== null) {
    if (depositRefund.deposit.status !== 'SETTLED') {
      // A deposit refund is made while IN_SETTLEMENT, and a deposit only goes on to SETTLED.
      throw new Error(
        `Deposit ${depositRefund.depositId} is ${depositRefund.deposit.status}: no refund could have come from it`,
      );
    }
    leaseId = depositRefund.deposit.leaseId;
    type = 'REFUND_RETURN';
    row = await tx.creditTransaction.create({
      data: {
        leaseId,
        type,
        amountPaise: CREDIT_SIGN.REFUND_RETURN * amountPaise,
        reason: `${note} The deposit was settled meanwhile, so the money is credit on the lease.`,
        occurredOn: today,
      },
      select: { id: true },
    });
    await tx.razorpayRefund.update({
      where: { id: refund.id },
      data: { returnCreditTransactionId: row.id },
    });
  } else {
    return { undone: { kind: 'NOTHING' }, creditApplied: [] };
  }
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { increment: amountPaise } },
  });
  // Unlike the Owner's own reversal (27c), not refused for an archived member: money that
  // didn't leave is the tenants' whatever happened since. The late-capture exception to SPEC
  // rule 6, and creditToRefund shows it.
  // Nothing is swept: the deposit is SETTLED or absent.
  const { applied } = await applyLeaseCredit(tx, leaseId, { today });
  return { undone: { kind: 'CREDIT', creditTransactionId: row.id, type }, creditApplied: applied };
}

// PRECONDITION: none; it takes the lease lock itself, as applyCapturedPayment does. Call it in
// its own transaction.
export async function finishRazorpayRefund(
  tx: Prisma.TransactionClient,
  refundId: string,
  report: RefundReport,
  actor: Actor,
): Promise<FinishOutcome> {
  await lockLeaseForUpdate(tx, await leaseOf(tx, refundId));
  const refund = await readLocked(tx, refundId);
  const reported = report.razorpayRefundId;

  // One of ours is one Razorpay refund. Another id means a mix-up somewhere: touch nothing.
  if (
    reported !== null &&
    refund.razorpayRefundId !== null &&
    reported !== refund.razorpayRefundId
  ) {
    return {
      outcome: 'CONFLICT',
      problem: `Razorpay reports ${reported} for refund ${refund.id}, which is ${refund.razorpayRefundId}.`,
    };
  }
  if (!MOVES_FROM[report.status].includes(refund.state)) {
    if (report.status === 'processed' && refund.state === 'FAILED') {
      return {
        outcome: 'CONFLICT',
        problem: `Razorpay reports ${reported} processed, but it had failed and was undone in our books. Check it in the Razorpay dashboard.`,
      };
    }
    return UNCHANGED; // already there, or further on
  }

  const now = new Date();
  const razorpayRefundId = reported ?? refund.razorpayRefundId;
  if (report.status === 'pending') {
    if (!(await move(tx, refund, { state: 'PENDING', razorpayRefundId }))) {
      return UNCHANGED;
    }
    return { outcome: 'PENDING' };
  }

  if (report.status === 'processed') {
    if (!(await move(tx, refund, { state: 'PROCESSED', razorpayRefundId, processedAt: now }))) {
      return UNCHANGED;
    }
    // A capture problem's money is back where it came from: the problem is dealt with. Only
    // now, because resolving is final and the refund could still have failed.
    let resolved = false;
    if (refund.depositRefund === null && refund.creditRefund === null) {
      const { count } = await tx.payment.updateMany({
        where: { id: refund.paymentId, captureProblem: { not: null }, captureResolvedAt: null },
        data: {
          captureResolvedAt: now,
          captureResolutionNote: `Refunded through Razorpay (${razorpayRefundId}).`,
        },
      });
      resolved = count === 1;
    }
    await recordAudit(tx, {
      ...actor,
      action: 'RAZORPAY_REFUND_PROCESSED',
      ...auditTarget(refund),
      before: { state: refund.state },
      after: {
        state: 'PROCESSED',
        razorpayRefundRowId: refund.id,
        razorpayRefundId,
        amountPaise: refund.amountPaise,
        number: refund.depositRefund?.number ?? refund.creditRefund?.number ?? null,
        captureProblemResolved: resolved,
      },
    });
    return { outcome: 'PROCESSED' };
  }

  const moved = await move(tx, refund, {
    state: 'FAILED',
    razorpayRefundId,
    failedAt: now,
    failureReason: report.reason,
  });
  if (!moved) {
    return UNCHANGED;
  }
  const settings = await readBillingSettings(tx);
  const today = todayIn(settings.timezone, now); // after the lock (§1 "Today")
  const { undone, creditApplied } = await undo(tx, refund, report.reason, today);
  if (undone.kind === 'NOTHING' && refund.state === 'PROCESSED') {
    // It resolved its capture problem when it was processed, and resolving is final. The money
    // is in our Razorpay balance again: somebody must send it back by hand.
    console.error('A capture-problem refund failed after it resolved the problem', {
      paymentId: refund.paymentId,
      razorpayRefundId,
    });
  }
  await recordAudit(tx, {
    ...actor,
    action: 'RAZORPAY_REFUND_FAILED',
    ...auditTarget(refund),
    reason: report.reason,
    before: { state: refund.state },
    after: {
      state: 'FAILED',
      razorpayRefundRowId: refund.id,
      razorpayRefundId,
      amountPaise: refund.amountPaise,
      number: refund.depositRefund?.number ?? refund.creditRefund?.number ?? null,
      undone,
      creditApplied,
    },
  });
  return { outcome: 'FAILED' };
}

// The state change, guarded in the UPDATE as well: false when something else moved it first.
// The Lease lock already makes the read above current; this is the second layer, as in
// applyCapturedPayment. Without both, a failed refund could be undone twice, which the unique
// reversesId would refuse with a 500.
async function move(
  tx: Prisma.TransactionClient,
  refund: LockedRefund,
  data: Prisma.RazorpayRefundUncheckedUpdateManyInput,
): Promise<boolean> {
  const { count } = await tx.razorpayRefund.updateMany({
    where: { id: refund.id, state: refund.state },
    data,
  });
  return count === 1;
}
