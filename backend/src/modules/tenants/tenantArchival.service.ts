import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import {
  alreadyArchivedError,
  archiveBlockedError,
  notArchivedError,
} from '../../lib/archivalErrors.js';
import { recordAudit, recordAudits, type AuditEntry } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { ARCHIVE_BLOCKING_LEASE_STATUSES } from '../../lib/occupancy.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare, lockTenantById } from '../../lib/tenantLocks.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { revokeSessionsAfterCommit, turnOffAccess } from './tenantLogin.service.js';
import { getTenant, type TenantDetail } from './tenants.service.js';

// Moving a guest's card to the "former guests" drawer (SPEC rule 6, ARCHITECTURE §5
// "Tenant archival"). Not while they still owe the hotel anything, or are owed anything: an
// open lease, an unpaid invoice, an unsettled deposit or credit not refunded on any lease
// they're on. Archiving also ends
// their access (login off, invites expired, sessions revoked). Unarchiving puts the card
// back but leaves login off: enabling it is a separate, deliberate step.

const BLOCKING_LIST_MAX = 10;

// Everything that stops this tenant being archived, read through LeaseTenant, so being on
// a lease as primary or co-tenant counts the same. Invoices belong to the lease, and every
// member is liable for all of it (SPEC rule 9), so any unpaid invoice on any lease they're
// on blocks them, ENDED leases included.
async function readBlockers(tx: Prisma.TransactionClient, tenantId: string, today: Date) {
  const onTheLease: Prisma.LeaseWhereInput = { tenants: { some: { tenantId } } };
  const leases = await tx.lease.findMany({
    where: { ...onTheLease, status: { in: [...ARCHIVE_BLOCKING_LEASE_STATUSES] } },
    select: {
      status: true,
      flat: {
        select: {
          number: true,
          floor: { select: { number: true, building: { select: { name: true } } } },
        },
      },
    },
    orderBy: { id: 'asc' },
  });
  const invoices = await tx.invoice.findMany({
    where: { lease: onTheLease, status: { in: [...UNPAID_INVOICE_STATUSES] } },
    select: { number: true },
    orderBy: { number: 'asc' },
  });
  const deposits = await tx.deposit.findMany({
    where: { lease: onTheLease, status: { not: 'SETTLED' } },
    select: { status: true, lease: { select: { flat: { select: { number: true } } } } },
    orderBy: { id: 'asc' },
  });
  // Credit with nowhere to go (piece 27c): on an ended lease whose deposit is settled or never
  // existed. While a deposit is being settled the credit joins it, and the deposit blocks.
  const credits = await tx.lease.findMany({
    where: {
      ...onTheLease,
      status: 'ENDED',
      creditBalancePaise: { gt: 0 },
      OR: [{ deposit: { is: null } }, { deposit: { is: { status: 'SETTLED' } } }],
    },
    select: { creditBalancePaise: true, flat: { select: { number: true } } },
    orderBy: { id: 'asc' },
  });
  // Still living there (piece 28c): a renewed lease ends when its renewal is activated, up to
  // a month before its last day. A roommate leaving at the renewal is on it until that day.
  // `end` only takes a last day up to today, so no lease it ended is found here. Nor is one the
  // tenants backed out of (piece 28d): its last day, the day before the start, may be ahead,
  // but they never lived there. The last day itself doesn't block, as `end` can record that
  // day as today.
  const living = await tx.lease.findMany({
    where: {
      ...onTheLease,
      status: 'ENDED',
      endReason: { not: 'BACKED_OUT' },
      moveOutDate: { gt: today },
    },
    select: { moveOutDate: true, flat: { select: { number: true } } },
    orderBy: { id: 'asc' },
  });
  // Refunds through Razorpay not finished yet (piece 38c): one that fails puts the money back on
  // the lease, so the tenants would be owed it again.
  const razorpayRefunds = await tx.razorpayRefund.findMany({
    where: {
      state: { in: ['REQUESTED', 'PENDING'] },
      OR: [
        { depositRefund: { deposit: { lease: onTheLease } } },
        { creditRefund: { lease: onTheLease } },
      ],
    },
    select: {
      depositRefund: { select: { number: true } },
      creditRefund: { select: { number: true } },
    },
    orderBy: { requestedAt: 'asc' },
  });
  return { leases, invoices, deposits, credits, living, razorpayRefunds };
}

// ReturnType<F> is the type a function returns; Awaited<P> unwraps a Promise. Together
// they give the shape readBlockers resolves to, so this type follows its `select`s: add a
// field to a query and it's available here, with no hand-written copy to keep in step.
type Blockers = Awaited<ReturnType<typeof readBlockers>>;

// "a, b, c" with at most 10 shown, then "and N more" (as piece 10's guard does).
function listed(items: string[]): string {
  const shown = items.slice(0, BLOCKING_LIST_MAX);
  const more = items.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

// One message naming every reason, or null when nothing blocks.
function blockedMessage({
  leases,
  invoices,
  deposits,
  credits,
  living,
  razorpayRefunds,
}: Blockers): string | null {
  const reasons: string[] = [];
  const fixes: string[] = [];
  if (living.length > 0) {
    // Set on every ENDED lease (CHECK Lease_move_out); the query filtered on it.
    const names = living.map(
      (lease) => `flat ${lease.flat.number} (until ${toDateOnly(lease.moveOutDate!)})`,
    );
    reasons.push(`a last day still to come: ${listed(names)}`);
    fixes.push('wait until their last day has passed');
  }
  if (leases.length > 0) {
    const names = leases.map(
      (lease) =>
        `flat ${lease.flat.number} (floor ${lease.flat.floor.number}, ${lease.flat.floor.building.name}, ${lease.status})`,
    );
    reasons.push(`open leases: ${listed(names)}`);
    fixes.push('end or cancel the leases');
  }
  if (invoices.length > 0) {
    reasons.push(`unpaid invoices: ${listed(invoices.map((invoice) => invoice.number))}`);
    fixes.push('get the invoices paid or voided');
  }
  if (deposits.length > 0) {
    const names = deposits.map(
      (deposit) => `flat ${deposit.lease.flat.number} (${deposit.status})`,
    );
    reasons.push(`unsettled deposits: ${listed(names)}`);
    fixes.push('settle the deposits');
  }
  if (credits.length > 0) {
    const names = credits.map(
      (lease) => `flat ${lease.flat.number} (${formatRupees(lease.creditBalancePaise)})`,
    );
    reasons.push(`credit not refunded: ${listed(names)}`);
    fixes.push('refund the credit');
  }
  if (razorpayRefunds.length > 0) {
    // A deposit or credit refund: one of the two is always set (the query's OR).
    const names = razorpayRefunds.map(
      (refund) => (refund.depositRefund ?? refund.creditRefund)!.number!,
    );
    reasons.push(`refunds through Razorpay in progress: ${listed(names)}`);
    fixes.push('wait for Razorpay to finish the refunds');
  }
  if (reasons.length === 0) {
    return null;
  }
  // "a", "a and b", "a, b and c"
  const todo = fixes.length > 1 ? `${fixes.slice(0, -1).join(', ')} and ${fixes.at(-1)}` : fixes[0];
  return `Can't archive this tenant while they have ${reasons.join('; ')}. First ${todo}.`;
}

export async function archiveTenant(
  tenantId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantDetail; sessionsRevoked: boolean }> {
  const userId = await prisma.$transaction(async (tx) => {
    // The Tenant row first, like every tenant change: an enable, accept, PATCH or second
    // archive for this tenant waits here, then sees the result. A Phase 3 roster add takes
    // this row FOR SHARE (§1), so no lease can gain this tenant between guard and commit.
    const locked = await lockTenantById(tx, tenantId);
    if (!locked) {
      throw notFound('Tenant');
    }
    const { archivedAt } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { archivedAt: true },
    });
    if (archivedAt !== null) {
      throw alreadyArchivedError('tenant');
    }
    // Then their leases (Tenant → Lease), so no invoice or deposit on them can change
    // under the guard.
    await lockLeasesOfTenantForShare(tx, tenantId);
    const settings = await readBillingSettings(tx);
    const today = todayIn(settings.timezone, new Date()); // after the locks (§1 "Today")
    const message = blockedMessage(await readBlockers(tx, tenantId, today));
    if (message !== null) {
      throw archiveBlockedError(message);
    }

    const now = new Date();
    await tx.tenant.update({ where: { id: tenantId }, data: { archivedAt: now } });
    // Login off (if it was on) and every live invite expired: the same step as disable-login.
    const { loginDisabled, expiredInvites } = await turnOffAccess(tx, locked.userId, now);

    const base = { actorType: claims.role, actorUserId: claims.userId, ip };
    const entries: AuditEntry[] = [
      {
        ...base,
        action: 'ENTITY_ARCHIVED',
        entityType: 'TENANT',
        entityId: tenantId,
        before: { archivedAt: null },
        after: { archivedAt: now.toISOString(), expiredInvites },
      },
    ];
    // A second row when this archive turned login off, so the TENANT_LOGIN_* rows alone
    // answer "when could this tenant log in?" (each ENABLED has a DISABLED before it).
    if (loginDisabled) {
      entries.push({
        ...base,
        action: 'TENANT_LOGIN_DISABLED',
        entityType: 'TENANT',
        entityId: tenantId,
        before: { loginEnabled: true },
        after: { loginEnabled: false, cause: 'ARCHIVED' },
      });
    }
    await recordAudits(tx, entries);
    return locked.userId;
  });

  // After the commit, and always (even if login was already off): this also ends any
  // session an earlier failed revoke left. A Redis failure here is a 200 that says so.
  const sessionsRevoked = await revokeSessionsAfterCommit(tenantId, userId, 'archiving');
  return { tenant: await getTenant(tenantId), sessionsRevoked };
}

// No guard: putting the card back is always safe. Login stays off; the Owner enables it
// (and re-sends the invite if they never set a password) as separate steps.
export async function unarchiveTenant(
  tenantId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantDetail }> {
  await prisma.$transaction(async (tx) => {
    const locked = await lockTenantById(tx, tenantId);
    if (!locked) {
      throw notFound('Tenant');
    }
    const { archivedAt } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { archivedAt: true },
    });
    if (archivedAt === null) {
      throw notArchivedError('tenant');
    }
    await tx.tenant.update({ where: { id: tenantId }, data: { archivedAt: null } });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'ENTITY_UNARCHIVED',
      entityType: 'TENANT',
      entityId: tenantId,
      before: { archivedAt: archivedAt.toISOString() },
      after: { archivedAt: null },
      ip,
    });
  });
  return { tenant: await getTenant(tenantId) };
}
