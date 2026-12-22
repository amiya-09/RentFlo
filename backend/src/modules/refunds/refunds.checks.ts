import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, validationFailed, type ErrorDetail } from '../../lib/AppError.js';
import type { LeaseEndReason } from '../../../generated/prisma/enums.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import type { ManualRefundBody, RefundBody } from './refunds.schemas.js';

// What both refunds check the same way (piece 27c). PRECONDITION for every function here:
// the caller holds the lease FOR UPDATE.

function requestIdUsed(): AppError {
  return validationFailed([
    {
      path: ['requestId'],
      message: 'This request was already used for something else. Reload the form and try again.',
    },
  ]);
}

// A union of object types, told apart by `kind` (a "discriminated union"): inside
// `if (target.kind === 'DEPOSIT')` TypeScript knows `target.depositId` exists.
export type RefundTarget =
  { kind: 'DEPOSIT'; depositId: string } | { kind: 'CREDIT'; leaseId: string };

// The refund this requestId already made, or null. A retry sends the same refund again; the
// same id on anything else (another amount, the other kind of refund) is a client bug, refused
// rather than answered with a refund that isn't the one being asked for. `razorpayRefundId`:
// its RazorpayRefund, when it went through Razorpay (piece 38c).
export async function findRefundReplay(
  tx: Prisma.TransactionClient,
  target: RefundTarget,
  body: RefundBody,
): Promise<{ id: string; razorpayRefundId: string | null } | null> {
  const select = {
    id: true,
    amountPaise: true,
    refundMethod: true,
    occurredOn: true,
    payeeTenantId: true,
    reference: true,
    razorpayRefund: { select: { id: true, paymentId: true } },
  } as const;
  const [deposit, credit] = await Promise.all([
    tx.depositTransaction.findUnique({
      where: { requestId: body.requestId },
      select: { ...select, depositId: true },
    }),
    tx.creditTransaction.findUnique({
      where: { requestId: body.requestId },
      select: { ...select, leaseId: true },
    }),
  ]);
  const stored = deposit ?? credit;
  if (stored === null) {
    return null;
  }
  const sameTarget =
    target.kind === 'DEPOSIT'
      ? deposit?.depositId === target.depositId
      : credit?.leaseId === target.leaseId;
  // Through Razorpay, the day, the payee and the reference are the app's, not the body's: the
  // payment it goes back through is what the Owner chose.
  const sameDetails =
    body.method === 'RAZORPAY'
      ? stored.razorpayRefund?.paymentId === body.sourcePaymentId
      : stored.occurredOn.getTime() === body.paidOn.getTime() &&
        stored.payeeTenantId === body.payeeTenantId &&
        stored.reference === (body.reference ?? null);
  const same =
    sameTarget &&
    stored.amountPaise === -body.amountPaise &&
    stored.refundMethod === body.method &&
    sameDetails;
  if (!same) {
    throw requestIdUsed();
  }
  return { id: stored.id, razorpayRefundId: stored.razorpayRefund?.id ?? null };
}

// The same requestId sent for another lease's refund at the same moment: findRefundReplay
// couldn't see it (a different Lease lock), so the unique index decided. Call it outside the
// transaction, because a failed statement aborts it.
export function refundRequestIdError(err: unknown): AppError | null {
  const index = uniqueViolationIndex(err);
  return index === 'DepositTransaction_requestId_key' || index === 'CreditTransaction_requestId_key'
    ? requestIdUsed()
    : null;
}

// The lease as the refund date's rule needs it: ended, so it has a last day (CHECK
// Lease_move_out) and an end time.
export interface EndedLease {
  moveOutDate: Date;
  endReason: LeaseEndReason | null;
  endedAt: Date | null;
  previousLeaseId: string | null; // set on a renewal
}

// The first day a refund can be dated. The money goes back once the tenants have left, so
// normally the move-out day. Tenants who backed out of a new lease (piece 28d) never moved
// in, and their last day, the day before the start, may still be ahead: from the day they
// backed out. Not a renewal they backed out of: they still live there under the old lease
// until its last day, which is this one's move-out day, and the deposit that moved over still
// secures those days. Its refunds keep the move-out day.
function firstRefundDay(lease: EndedLease, timeZone: string): { day: Date; named: string } {
  const neverMovedIn = lease.endReason === 'BACKED_OUT' && lease.previousLeaseId === null;
  if (neverMovedIn && lease.endedAt !== null) {
    return { day: todayIn(timeZone, lease.endedAt), named: 'the day they backed out' };
  }
  return { day: lease.moveOutDate, named: 'the move-out day' };
}

// The recipient is on this lease, and the day is between the first refund day and today,
// both included. All problems at once, so the form can mark every field. A refund the Owner
// paid themselves; one through Razorpay is checked by checkSource.
export async function checkRecipientAndDay(
  tx: Prisma.TransactionClient,
  leaseId: string,
  body: ManualRefundBody,
  { lease, today, timeZone }: { lease: EndedLease; today: Date; timeZone: string },
): Promise<void> {
  const member = await tx.leaseTenant.findUnique({
    where: { leaseId_tenantId: { leaseId, tenantId: body.payeeTenantId } },
    select: { tenantId: true },
  });
  const first = firstRefundDay(lease, timeZone);
  const problems: ErrorDetail[] = [];
  if (body.paidOn < first.day) {
    problems.push({
      path: ['paidOn'],
      message: `The refund date can't be before ${first.named} (${toDateOnly(first.day)}).`,
    });
  }
  if (body.paidOn > today) {
    problems.push({
      path: ['paidOn'],
      message: `The refund date can't be after today (${toDateOnly(today)}).`,
    });
  }
  if (!member) {
    problems.push({
      path: ['payeeTenantId'],
      message: 'The refund must go to a tenant on this lease.',
    });
  }
  if (problems.length > 0) {
    throw validationFailed(problems);
  }
}

export function alreadyReversed(number: string): AppError {
  return new AppError(409, `${number} is already reversed.`, 'INVALID_STATUS');
}

// The Owner's reversal is for a refund they paid themselves and got wrong. One through Razorpay
// is undone by the app, once, when Razorpay reports that it failed (finishRazorpayRefund).
export function razorpayNotReversible(number: string): AppError {
  return new AppError(
    409,
    `${number} went through Razorpay, so it's undone only if Razorpay reports that it failed. Check it to see where it stands.`,
    'NOT_REVERSIBLE',
  );
}
