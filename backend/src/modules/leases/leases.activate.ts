import type { LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { addDays, firstDayOfMonth, monthLabel, toDateOnly, todayIn } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { liveLeaseWhere } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { errorMessage } from '../../lib/safeError.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import type { Warning } from '../../lib/warnings.js';
import { issueInvoice, type Actor } from '../invoices/invoices.issue.js';
import { ensureRentInvoice, type EnsureRentResult } from '../invoices/invoices.rent.js';
import { checkNoPendingPayment } from '../payments/payments.pending.js';
import { lockFlatForUpdate } from '../property/property.locks.js';
import {
  inviteTenant,
  type InviteOutcome,
  type InviteSkipReason,
} from '../tenants/tenantInvites.js';
import { freezeAgreement } from './leases.agreement.js';
import { lockRenewalPair } from './leases.chain.js';
import { readMoveOut, readUnpaidDepositInvoice } from './leases.end.reads.js';
import { lockLeaseForUpdate, type LockedLease } from './leases.locks.js';
import { assertNoArchivedMember } from './leases.members.js';
import {
  checkPreviousLive,
  checkWindow,
  endPrevious,
  moveToRenewal,
  renewalAuditRows,
  type RenewalMove,
} from './leases.renew.activate.js';
import {
  assertDraft,
  auditRoster,
  checkRenewalStart,
  getLease,
  type LeaseDetail,
} from './leases.service.js';
import { rosterOrder, type LeaseMember } from './leases.views.js';

// POST /leases/:id/activate (piece 22, ARCHITECTURE §3.1 and §5 "Activate"). DRAFT → ACTIVE
// in one transaction: the lease, its deposit and DEPOSIT invoice, the current month's rent,
// and the audit row. Invites go out after the commit. A renewal draft (piece 28b) also ends
// the lease it renews and moves its deposit and credit across (leases.renew.activate.ts).
//
// Locks, in the global order (§1): the Flat FOR UPDATE → the roster's Tenants FOR SHARE in id
// order → the Lease FOR UPDATE (for a renewal: the lease it renews, then the renewal, oldest
// first) → money rows → the Counters (CREDIT_NOTE before INVOICE). The Flat is
// FOR UPDATE, not rule 3's FOR SHARE: two activations on one flat then queue, and the second
// sees the first's ACTIVE lease, so the service check is the real guard and the
// Lease_one_live_per_flat index only the backstop.

// What happened to each member's invite, for the response (one line per member in the UI).
export type InviteResult =
  'SENT' | 'NOT_SENT' | 'ALREADY_INVITED' | 'HAS_ACCOUNT' | 'LOGIN_DISABLED';

export interface MemberInvite {
  tenantId: string;
  name: string;
  result: InviteResult;
}

export interface ActivateResult {
  lease: LeaseDetail;
  invites: MemberInvite[];
  warnings: Warning[];
  // A renewal only (null otherwise): the lease it ended, and what moved across. Enough for
  // the success screen without a refetch.
  previousLease: RenewalMove['previousLease'] | null;
  transfer: RenewalMove['transfer'] | null;
}

function flatOccupiedError(message: string): AppError {
  return new AppError(409, message, 'FLAT_OCCUPIED');
}

// The month before `currentMonth`'s first day, as the 1st of that month.
function previousMonth(currentMonth: Date): Date {
  return firstDayOfMonth(addDays(currentMonth, -1));
}

// D1: activation bills the current month only. A lease that began in an earlier month has
// those months generated from the lease page (POST /invoices/generate, piece 21).
function backdatedStartWarning(startDate: Date, currentMonth: Date): Warning[] {
  const startMonth = firstDayOfMonth(startDate);
  if (startMonth >= currentMonth) {
    return [];
  }
  const lastMissed = previousMonth(currentMonth);
  const missed =
    startMonth.getTime() === lastMissed.getTime()
      ? monthLabel(startMonth)
      : `${monthLabel(startMonth)} to ${monthLabel(lastMissed)}`;
  return [
    {
      code: 'BACKDATED_START',
      message: `This lease started on ${toDateOnly(startDate)}. Only ${monthLabel(currentMonth)} was billed now; generate ${missed} from the lease page.`,
    },
  ];
}

// The current month's RENT invoice id, if activation issued one.
function rentInvoiceIdOf(result: EnsureRentResult): string | null {
  switch (result.outcome) {
    case 'CREATED':
      return result.invoiceId;
    case 'NOT_BILLABLE':
      // BEFORE_START: the lease starts in a later month, which the monthly job bills once
      // that month starts (D1). NOTHING_DUE: a rent so small these days round to ₹0.
      return null;
    case 'EXISTS':
      // A draft can't have invoices (CHARGE and generate refuse DRAFT), so this is a bug.
      throw new Error('A draft already had a rent invoice for this month');
    default: {
      const unreachable: never = result;
      throw new Error(`Unhandled outcome ${JSON.stringify(unreachable)}`);
    }
  }
}

// How each skip shows in the response. ARCHIVED can't happen after activation (an ACTIVE
// lease blocks the archive); it reads as "not sent" so the union stays complete.
const SKIP_RESULTS: Record<InviteSkipReason, InviteResult> = {
  ARCHIVED: 'NOT_SENT',
  LOGIN_DISABLED: 'LOGIN_DISABLED',
  HAS_PASSWORD: 'HAS_ACCOUNT',
  ALREADY_INVITED: 'ALREADY_INVITED',
};

function toInviteResult(invite: InviteOutcome): InviteResult {
  switch (invite.outcome) {
    case 'SENT':
      return 'SENT';
    case 'EMAIL_FAILED':
      return 'NOT_SENT'; // the token exists; the Owner re-sends from the tenant page
    case 'SKIPPED':
      return SKIP_RESULTS[invite.reason];
    default: {
      const unreachable: never = invite;
      throw new Error(`Unhandled outcome ${JSON.stringify(unreachable)}`);
    }
  }
}

// One member's invite, after the activation committed. A failure here never undoes the
// activation: it becomes NOT_SENT, logged with the tenant id only.
async function inviteMember(
  tenantId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<InviteResult> {
  try {
    return toInviteResult(await inviteTenant(tenantId, claims, ip, { keepLiveInvite: true }));
  } catch (err) {
    console.error('Activation invite failed', {
      tenantId,
      error: errorMessage(err),
    });
    return 'NOT_SENT';
  }
}

export async function activateLease(
  leaseId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ActivateResult> {
  // Unlocked read: 404, the early refusals (no locks needed), the flat (a lease's flat never
  // changes) and which Tenants to lock. The roster itself is read again under the Lease
  // lock: a roster PUT that commits while we wait is what gets activated.
  const found = await prisma.lease.findUnique({
    where: { id: leaseId },
    select: {
      status: true,
      previousLeaseId: true,
      flat: { select: { id: true, number: true } },
      tenants: { select: { tenantId: true } },
    },
  });
  if (!found) {
    throw notFound('Lease');
  }
  assertDraft(found.status, 'activated');
  // previousLeaseId never changes, so it needs no lock.
  const previousLeaseId = found.previousLeaseId;
  const flat = found.flat;

  let activated: { members: LeaseMember[]; warnings: Warning[]; move: RenewalMove | null };
  try {
    activated = await prisma.$transaction(async (tx) => {
      // 1. The Flat. Can't be archived today (a DRAFT blocks a flat archive); checked anyway,
      //    as the second layer.
      const lockedFlat = await lockFlatForUpdate(tx, flat.id);
      if (!lockedFlat) {
        throw notFound('Flat');
      }
      if (lockedFlat.archivedAt !== null) {
        throw new AppError(409, `Flat ${flat.number} is archived. Unarchive it first.`, 'ARCHIVED');
      }
      // 2. The Tenants, for the lock order only (§1 rule 2). Nothing is refused here: a member
      //    a concurrent PUT removed may since have been archived, and isn't on the lease.
      await lockTenantsForShare(
        tx,
        found.tenants.map((m) => m.tenantId),
      );
      // 3. The Lease, then its status again under the lock. A renewal also locks the lease it
      //    renews, first: two leases are always locked oldest first (§1, leases.chain.ts).
      let locked: LockedLease | null;
      if (previousLeaseId === null) {
        locked = await lockLeaseForUpdate(tx, leaseId);
      } else {
        [, locked] = await lockRenewalPair(tx, previousLeaseId, leaseId);
      }
      if (!locked) {
        throw notFound('Lease');
      }
      assertDraft(locked.status, 'activated');
      // The lease being renewed, read under its lock: what ending it settles.
      const previous = previousLeaseId === null ? null : await readMoveOut(tx, previousLeaseId);
      if (previous !== null) {
        checkPreviousLive(previous);
      }

      // Everything that decides is read under the Lease lock.
      const lease = await tx.lease.findUniqueOrThrow({
        where: { id: leaseId },
        select: {
          id: true,
          startDate: true,
          endDate: true,
          moveOutDate: true,
          monthlyRentPaise: true,
          depositPaise: true,
          tenants: {
            select: {
              tenantId: true,
              role: true,
              tenant: { select: { user: { select: { name: true } } } },
            },
          },
        },
      });
      const members = lease.tenants
        .map((m): LeaseMember => ({ id: m.tenantId, name: m.tenant.user.name, role: m.role }))
        .sort(rosterOrder);

      // Checks, all before any write.
      // At most one PRIMARY is the index LeaseTenant_one_primary; "at least one" is here.
      if (!members.some((m) => m.role === 'PRIMARY')) {
        throw new AppError(
          409,
          'This lease has no primary tenant. Set one in the roster before activating.',
          'NO_PRIMARY_TENANT',
        );
      }
      await assertNoArchivedMember(tx, leaseId, { action: 'activating this lease' });
      // The lease being renewed doesn't count: activating ends it.
      const live = await tx.lease.findFirst({
        where: {
          flatId: flat.id,
          ...liveLeaseWhere,
          id: { notIn: previous === null ? [leaseId] : [leaseId, previous.id] },
        },
        select: { status: true, startDate: true },
      });
      if (live) {
        throw flatOccupiedError(
          `Flat ${flat.number} already has a live lease (${live.status}, from ${toDateOnly(live.startDate)}). End that lease first if the tenants have left, or cancel this draft.`,
        );
      }
      const settings = await readBillingSettings(tx);
      const now = new Date(); // after the locks (§1 "Today")
      const today = todayIn(settings.timezone, now);
      // The last day of the term may be today; a term that is already over may not start.
      if (lease.endDate < today) {
        throw atField(
          new AppError(
            409,
            `This lease's term ended on ${toDateOnly(lease.endDate)}, before today. Change the end date or cancel this draft.`,
            'TERM_ENDED',
          ),
          ['endDate'],
        );
      }
      if (previous !== null) {
        // The renewal's start is frozen and was checked when it was set, so this is the second
        // layer (Lease_dates the third).
        await checkRenewalStart(tx, lease.startDate, previous.id);
        checkWindow(lease.startDate, today);
        // Activating stops the *old* lease's deposit invoice; this lease has none yet.
        checkNoPendingPayment(
          await readUnpaidDepositInvoice(tx, previous.id),
          'Activate the renewal',
        );
      }

      // Writes. The Leases are held, so the money rows follow §1's rule; each issueInvoice
      // takes the Counter last.
      const actor: Actor = { actorType: claims.role, actorUserId: claims.userId, ip };
      const ctx = { issueDate: today, settings, actor };
      // The lease being renewed ends first, so the flat never has two live leases
      // (Lease_one_live_per_flat is checked on every statement).
      const lastDay =
        previous === null ? null : await endPrevious(tx, previous, lease.startDate, now);
      await tx.lease.update({
        where: { id: leaseId },
        data: { status: 'ACTIVE', activatedAt: now },
      });

      let depositInvoiceId: string | null = null;
      let move: RenewalMove | null = null;
      if (previous !== null && lastDay !== null) {
        move = await moveToRenewal(tx, {
          previous,
          renewal: lease,
          lastDay,
          today,
          now,
          ctx,
        });
        depositInvoiceId = move.transfer.topUpInvoice?.id ?? null;
      } else if (lease.depositPaise > 0) {
        const invoice = await issueInvoice(tx, {
          type: 'DEPOSIT',
          leaseId,
          lines: [
            { kind: 'DEPOSIT', description: 'Security deposit', amountPaise: lease.depositPaise },
          ],
          issueDate: today,
          settings,
          actor,
        });
        // balancePaise starts at 0: nothing is collected until the invoice is paid (piece 25).
        await tx.deposit.create({ data: { leaseId, invoiceId: invoice.id, status: 'PENDING' } });
        depositInvoiceId = invoice.id;
      }

      // D1: always the current month. A lease starting in a later month comes back
      // NOT_BILLABLE (BEFORE_START), so no separate "has it started?" test is needed.
      const currentMonth = firstDayOfMonth(today);
      // Credit carried over from the previous lease is on the renewal before the top-up and this
      // rent are issued, so each issue applies it (issueInvoice). A renewal that issues neither
      // (it starts next month and needs no top-up) keeps it for the job's bill on the 1st.
      const rentInvoiceId = rentInvoiceIdOf(await ensureRentInvoice(tx, lease, currentMonth, ctx));

      // What was agreed, word for word, before anybody can edit a name or a setting.
      await freezeAgreement(tx, leaseId, now);

      await recordAudit(tx, {
        ...actor,
        action: 'LEASE_ACTIVATED',
        entityType: 'LEASE',
        entityId: leaseId,
        before: { status: 'DRAFT' },
        after: {
          status: 'ACTIVE',
          activatedAt: now.toISOString(),
          tenants: auditRoster(
            members.map((m): { tenantId: string; role: LeaseTenantRole } => ({
              tenantId: m.id,
              role: m.role,
            })),
          ),
          depositInvoiceId,
          rentInvoiceId,
          ...(move === null ? {} : { renewal: renewalAuditRows(move) }),
        },
      });
      return {
        members,
        warnings: [
          ...(move?.warnings ?? []),
          ...backdatedStartWarning(lease.startDate, currentMonth),
        ],
        move,
      };
    });
  } catch (err) {
    // The backstop: reached only if two activations of one flat got past the service check,
    // which the Flat lock prevents. Same code, its own message, so tests can tell the layers
    // apart. Caught outside the transaction: a failed statement aborts it.
    if (uniqueViolationIndex(err) === 'Lease_one_live_per_flat') {
      throw flatOccupiedError(
        `Another lease on flat ${flat.number} was activated a moment ago. Reload the flat to see it.`,
      );
    }
    throw err;
  }

  // After the commit, one member at a time (each locks only its own Tenant row), primary
  // first. Sent from here, never inside the transaction: no email for a rolled-back lease.
  const invites: MemberInvite[] = [];
  for (const member of activated.members) {
    invites.push({
      tenantId: member.id,
      name: member.name,
      result: await inviteMember(member.id, claims, ip),
    });
  }
  return {
    lease: await getLease(leaseId),
    invites,
    warnings: activated.warnings,
    previousLease: activated.move?.previousLease ?? null,
    transfer: activated.move?.transfer ?? null,
  };
}
