import { AppError, notFound } from '../../lib/AppError.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { addDays, toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { isLiveStatus } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { checkNoPendingPayment } from '../payments/payments.pending.js';
import {
  checkNoRenewalDraft,
  closeLease,
  previewClose,
  type EndPreview,
  type EndResult,
} from './leases.end.js';
import { readMoveOut, readUnpaidDepositInvoice, type MoveOutRead } from './leases.end.reads.js';
import { lockLeaseForUpdate } from './leases.locks.js';
import type { BackOutBody } from './leases.schemas.js';
import { getLease } from './leases.service.js';

// POST /leases/:id/back-out and its preview (piece 28d, §6 item 21; ARCHITECTURE §5 "Backing
// out before the start"). The tenants of an ACTIVE lease, or one under notice, back out
// before moving in. The lease ends like any other (closeLease, shared with `end`), with the
// day before the start as its last day and `endReason` BACKED_OUT: no day was lived, so every
// RENT invoice is credited in full, the unpaid deposit invoice is closed, and the deposit is
// settled as in piece 27 (refunded, or a cancellation CHARGE deducted from it).
//
// A renewal activated before its start backs out the same way. It ends on the old lease's
// last day, the deposit it brought over is settled, and that settlement covers the old
// lease's unpaid invoices (piece 28c). The old lease stays ENDED by RENEWED: that's what
// happened, and ENDED is final.
//
// Locks: the Lease FOR UPDATE, then money rows, then the Counters, as `end`.

// The start day itself is allowed: on the morning they were to move in, the Owner knows
// whether they did. From the next day on they've lived there, and `end` takes a last day.
export function checkBackOut(lease: MoveOutRead, today: Date): void {
  if (!isLiveStatus(lease.status)) {
    throw new AppError(
      409,
      lease.status === 'ENDED'
        ? 'This lease has already ended.'
        : `This lease is ${lease.status}. Only an ACTIVE lease or one under notice can be backed out of.`,
      'INVALID_STATUS',
    );
  }
  checkNoRenewalDraft(lease, 'backing out');
  if (today > lease.startDate) {
    throw new AppError(
      409,
      `They have lived here since ${toDateOnly(lease.startDate)}. End the lease with their last day instead.`,
      'INVALID_STATUS',
    );
  }
}

// The day before the start: the last day of a lease nobody lived in (CHECK Lease_backed_out).
function lastDayOf(lease: MoveOutRead): Date {
  return addDays(lease.startDate, -1);
}

export interface BackOutPreview extends EndPreview {
  lastDay: string; // YYYY-MM-DD, the day before the start
}

// GET /leases/:id/back-out-preview. Writes nothing; refused with the same errors.
export async function previewBackOut(leaseId: string): Promise<BackOutPreview> {
  const lease = await readMoveOut(prisma, leaseId);
  if (lease === null) {
    throw notFound('Lease');
  }
  checkBackOut(lease, await ownerToday(prisma));
  const depositInvoice = await readUnpaidDepositInvoice(prisma, leaseId);
  checkNoPendingPayment(depositInvoice, 'Back out');
  const lastDay = lastDayOf(lease);
  return { lastDay: toDateOnly(lastDay), ...previewClose(lease, lastDay, depositInvoice) };
}

export async function backOutLease(
  leaseId: string,
  body: BackOutBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<EndResult> {
  const actor: Actor = { actorType: claims.role, actorUserId: claims.userId, ip };
  const { moveOut, warnings } = await prisma.$transaction(async (tx) => {
    await lockLeaseForUpdate(tx, leaseId);
    const lease = await readMoveOut(tx, leaseId);
    if (lease === null) {
      throw notFound('Lease');
    }
    const settings = await readBillingSettings(tx);
    const now = new Date(); // after the lock (§1 "Today")
    const today = todayIn(settings.timezone, now);
    checkBackOut(lease, today);
    checkNoPendingPayment(await readUnpaidDepositInvoice(tx, leaseId), 'Back out');
    return closeLease(tx, lease, {
      lastDay: lastDayOf(lease),
      endReason: 'BACKED_OUT',
      endNote: body?.note ?? null,
      clock: { now, today, settings },
      actor,
    });
  });
  return { lease: await getLease(leaseId), moveOut, warnings };
}
