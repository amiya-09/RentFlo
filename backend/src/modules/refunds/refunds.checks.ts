import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, validationFailed, type ErrorDetail } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import type { RefundBody } from './refunds.schemas.js';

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
// rather than answered with a refund that isn't the one being asked for.
export async function findRefundReplay(
  tx: Prisma.TransactionClient,
  target: RefundTarget,
  body: RefundBody,
): Promise<{ id: string } | null> {
  const select = {
    id: true,
    amountPaise: true,
    refundMethod: true,
    occurredOn: true,
    payeeTenantId: true,
    reference: true,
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
  const same =
    sameTarget &&
    stored.amountPaise === -body.amountPaise &&
    stored.refundMethod === body.method &&
    stored.occurredOn.getTime() === body.paidOn.getTime() &&
    stored.payeeTenantId === body.payeeTenantId &&
    stored.reference === (body.reference ?? null);
  if (!same) {
    throw requestIdUsed();
  }
  return { id: stored.id };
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

// The recipient is on this lease, and the day is between the move-out day and today, both
// included. All problems at once, so the form can mark every field.
export async function checkRecipientAndDay(
  tx: Prisma.TransactionClient,
  leaseId: string,
  body: RefundBody,
  { moveOutDate, today }: { moveOutDate: Date; today: Date },
): Promise<void> {
  const member = await tx.leaseTenant.findUnique({
    where: { leaseId_tenantId: { leaseId, tenantId: body.payeeTenantId } },
    select: { tenantId: true },
  });
  const problems: ErrorDetail[] = [];
  if (body.paidOn < moveOutDate) {
    problems.push({
      path: ['paidOn'],
      message: `The refund date can't be before the move-out day (${toDateOnly(moveOutDate)}).`,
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
