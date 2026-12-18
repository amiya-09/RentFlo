import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { getLease, type LeaseDetail } from '../leases/leases.service.js';
import {
  alreadyReversed,
  checkRecipientAndDay,
  findRefundReplay,
  refundRequestIdError,
} from '../refunds/refunds.checks.js';
import type { RefundBody, ReverseRefundBody } from '../refunds/refunds.schemas.js';
import { applyLeaseCredit, type AppliedCredit } from './credit.apply.js';

// POST /leases/:id/credit/refunds and POST /leases/:id/credit/refunds/:refundId/reverse
// (piece 27c; ARCHITECTURE §2.7). Credit that appears after a lease's deposit is SETTLED (a
// late credit note, an overpayment), or on an ended lease that never had a deposit, has
// nowhere to go: no bill will come. So it's paid back, numbered in the same RFD- series as
// deposit refunds.
//
// - While the deposit is being settled, credit joins it, so it's refunded from there.
// - On a live lease it pays the next bill.
//
// Locks: the recipient's Tenant FOR SHARE, then the Lease FOR UPDATE, then money rows, then the
// REFUND Counter (last), as for a deposit refund.

export interface CreditRefundResult {
  lease: LeaseDetail; // creditBalancePaise and allowedActions as they are now
  refundId: string; // its row in GET /leases/:id/credit
  credit: AppliedCredit; // waiting credit applied to unpaid invoices first
  created: boolean; // false: this requestId was used before, and that refund is returned
}

const NOTHING_APPLIED: AppliedCredit = { applied: [], balancePaise: 0, sweptPaise: 0 };

async function refundInTransaction(
  tx: Prisma.TransactionClient,
  leaseId: string,
  body: RefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<Omit<CreditRefundResult, 'lease'>> {
  await lockTenantsForShare(tx, [body.payeeTenantId]);
  if ((await lockLeaseForUpdate(tx, leaseId)) === null) {
    throw notFound('Lease');
  }

  // Before every other check: a retry must get its refund back.
  const replay = await findRefundReplay(tx, { kind: 'CREDIT', leaseId }, body);
  if (replay) {
    const { creditBalancePaise } = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { creditBalancePaise: true },
    });
    return {
      refundId: replay.id,
      credit: { ...NOTHING_APPLIED, balancePaise: creditBalancePaise },
      created: false,
    };
  }

  const lease = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: {
      status: true,
      moveOutDate: true,
      endReason: true,
      endedAt: true,
      previousLeaseId: true,
      deposit: { select: { status: true } },
    },
  });
  if (lease.status !== 'ENDED') {
    throw new AppError(
      409,
      `This lease is ${lease.status}, so its credit pays its next bill. Credit is refunded once the lease has ended.`,
      'INVALID_STATUS',
    );
  }
  if (lease.deposit?.status === 'IN_SETTLEMENT') {
    throw new AppError(
      409,
      "This lease's deposit is being settled, and credit on the lease joins it. Refund it from the deposit.",
      'INVALID_STATUS',
    );
  }
  const settings = await readBillingSettings(tx);
  const today = todayIn(settings.timezone, new Date()); // after the locks (§1 "Today")
  // An ENDED lease has a last day (CHECK Lease_move_out).
  await checkRecipientAndDay(tx, leaseId, body, {
    lease: { ...lease, moveOutDate: lease.moveOutDate! },
    today,
    timeZone: settings.timezone,
  });

  // What the tenants still owe is paid first: they're never paid back money they owe. The
  // deposit is SETTLED or absent, so nothing is swept.
  const { sweep, ...credit } = await applyLeaseCredit(tx, leaseId, { today });
  if (body.amountPaise > credit.balancePaise) {
    const left = `${formatRupees(credit.balancePaise)} of credit is left on this lease`;
    const paid = credit.applied.map((use) => use.number).join(', ');
    const message =
      credit.balancePaise === 0
        ? `There's no credit left on this lease to refund${paid === '' ? '' : `: it paid ${paid}`}.`
        : `${left}${paid === '' ? '' : `, after paying ${paid}`}.`;
    throw validationFailed([{ path: ['amountPaise'], message }]);
  }

  // The LAST lock (counter.ts). Numbered in the year it's recorded, as receipts are.
  const number = await allocateNumber(tx, 'REFUND', today.getUTCFullYear());
  const row = await tx.creditTransaction.create({
    data: {
      leaseId,
      type: 'REFUND',
      amountPaise: -body.amountPaise,
      number,
      requestId: body.requestId,
      payeeTenantId: body.payeeTenantId,
      refundMethod: body.method,
      reference: body.reference ?? null,
      occurredOn: body.paidOn,
    },
    select: { id: true },
  });
  const { creditBalancePaise } = await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { decrement: body.amountPaise } },
    select: { creditBalancePaise: true },
  });

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'CREDIT_TRANSACTION_CREATED',
    entityType: 'LEASE',
    entityId: leaseId,
    before: { creditBalancePaise: credit.balancePaise },
    after: {
      type: 'REFUND',
      number,
      method: body.method,
      payeeTenantId: body.payeeTenantId,
      // The ledger rows this caused (SPEC rule 8): the REFUND, and the APPLIED rows of the
      // credit that paid unpaid invoices first.
      creditTransactionId: row.id,
      amountPaise: -body.amountPaise,
      creditBalancePaise,
      creditApplied: credit.applied,
      creditSweep: sweep, // always null: the deposit is SETTLED or absent
    },
  });
  return {
    refundId: row.id,
    credit: { ...credit, balancePaise: creditBalancePaise },
    created: true,
  };
}

export async function refundCredit(
  leaseId: string,
  body: RefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<CreditRefundResult> {
  let done: Awaited<ReturnType<typeof refundInTransaction>>;
  try {
    done = await prisma.$transaction((tx) => refundInTransaction(tx, leaseId, body, claims, ip));
  } catch (err) {
    throw refundRequestIdError(err) ?? err;
  }
  return { lease: await getLease(leaseId), ...done };
}

// The money is owed to the tenants again, as credit, so the same rule as new credit applies:
// no archived member (an archived tenant is owed nothing), and it pays what the lease owes
// first. Lease lock only: the reversal names no tenant and takes no number.
async function reverseInTransaction(
  tx: Prisma.TransactionClient,
  leaseId: string,
  refundId: string,
  body: ReverseRefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<AppliedCredit> {
  if ((await lockLeaseForUpdate(tx, leaseId)) === null) {
    throw notFound('Lease');
  }
  const refund = await tx.creditTransaction.findFirst({
    where: { id: refundId, leaseId, type: 'REFUND' },
    select: { amountPaise: true, number: true, reversedBy: { select: { id: true } } },
  });
  if (refund === null) {
    throw notFound('Refund');
  }
  const number = refund.number!; // every REFUND has one (CHECK CreditTransaction_links)
  if (refund.reversedBy !== null) {
    throw alreadyReversed(number);
  }
  await assertNoArchivedMember(tx, leaseId, { action: 'reversing this refund' });

  const settings = await readBillingSettings(tx);
  const today = todayIn(settings.timezone, new Date()); // after the lock (§1 "Today")
  const amountPaise = -refund.amountPaise; // stored negative
  const before = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { creditBalancePaise: true },
  });
  const row = await tx.creditTransaction.create({
    data: {
      leaseId,
      type: 'REFUND_REVERSAL',
      amountPaise,
      reversesId: refundId,
      reason: body.reason,
      occurredOn: today,
    },
    select: { id: true },
  });
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { increment: amountPaise } },
  });
  const { sweep, ...credit } = await applyLeaseCredit(tx, leaseId, { today });

  await recordAudit(tx, {
    actorType: claims.role,
    actorUserId: claims.userId,
    ip,
    action: 'CREDIT_TRANSACTION_CREATED',
    entityType: 'LEASE',
    entityId: leaseId,
    reason: body.reason,
    before: { creditBalancePaise: before.creditBalancePaise },
    after: {
      type: 'REFUND_REVERSAL',
      number,
      creditTransactionId: row.id,
      amountPaise,
      creditBalancePaise: credit.balancePaise,
      creditApplied: credit.applied,
      creditSweep: sweep, // always null: the deposit is SETTLED or absent
    },
  });
  return credit;
}

export async function reverseCreditRefund(
  leaseId: string,
  refundId: string,
  body: ReverseRefundBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; credit: AppliedCredit }> {
  const credit = await prisma.$transaction((tx) =>
    reverseInTransaction(tx, leaseId, refundId, body, claims, ip),
  );
  return { lease: await getLease(leaseId), credit };
}
