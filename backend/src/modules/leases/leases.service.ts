import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositStatus,
  LeaseEndReason,
  LeaseStatus,
  LeaseTenantRole,
} from '../../../generated/prisma/enums.js';
import {
  AppError,
  atField,
  notFound,
  validationFailed,
  type ErrorDetail,
} from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import {
  addDays,
  daysFrom,
  firstDayOfMonth,
  lastDayOfMonth,
  renewalEnd,
  toDateOnly,
  todayIn,
  toMonthString,
} from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { isLiveStatus, liveLeaseWhere } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { ownerToday } from '../../lib/today.js';
import { lockTenantsForShare, type RosterTenant } from '../../lib/tenantLocks.js';
import type { Warning } from '../../lib/warnings.js';
import { lockFlatForShare } from '../property/property.locks.js';
import { monthsDue, unbilledIn } from '../billing/billing.rules.js';
import { leaseInvoices, type LeaseInvoices } from '../invoices/invoices.service.js';
import { leasePayments } from '../payments/payments.service.js';
import type { PaymentListItem } from '../payments/payments.views.js';
import { accountStatus, tenantInclude, type AccountStatus } from '../tenants/tenants.service.js';
import { readMoveOut } from './leases.end.reads.js';
import { lockLeaseForUpdate } from './leases.locks.js';
import { leaseWhere } from './leases.filters.js';
import { billedShortWarning, shortfallOf } from './leases.moveOut.js';
import { activatableFrom } from './leases.renew.rules.js';
import type {
  CreateLeaseBody,
  ListLeasesQuery,
  RecordNoticeBody,
  CancelLeaseBody,
  ReplaceLeaseTenantsBody,
  UpdateLeaseBody,
} from './leases.schemas.js';
import {
  baseView,
  flatSelect,
  leaseListInclude,
  ROLE_RANK,
  rosterOrder,
  toLeaseView,
  type LeaseListItem,
  type LeaseMember,
  type LeaseView,
} from './leases.views.js';

// Leases, Phase 3 (ARCHITECTURE §3.1, §5 "Lease drafts"). Owner-only (router guard).
// Piece 13: create a DRAFT with its roster, list and read. Piece 14: edit, re-roster and
// cancel a DRAFT. Piece 15: record and withdraw notice, and the expiring filter. Piece 16:
// renewal drafts. Phase 4: activate (piece 22, leases.activate.ts) and end (piece 26,
// leases.end.ts).

// ── Views (the list view is in leases.views.ts) ──

const leaseDetailInclude = {
  flat: flatSelect,
  tenants: { select: { role: true, tenant: { include: tenantInclude } } },
  previousLease: {
    select: { id: true, status: true, startDate: true, moveOutDate: true, endReason: true },
  },
  // A lease may have several renewals, but at most one that isn't CANCELLED (the partial
  // unique index Lease_one_renewal_per_lease). That one is the detail's `renewedBy`.
  renewals: {
    where: { status: { not: 'CANCELLED' } },
    select: { id: true, status: true, startDate: true },
    take: 1,
  },
  deposit: { select: { id: true, status: true, balancePaise: true, invoiceId: true } },
} satisfies Prisma.LeaseInclude;

type LeaseDetailRow = Prisma.LeaseGetPayload<{ include: typeof leaseDetailInclude }>;

export interface LeaseDetailMember extends LeaseMember {
  email: string;
  phone: string | null;
  accountStatus: AccountStatus; // e.g. INVITE_PENDING: a badge on the roster
  archived: boolean;
}

// The lease's deposit (piece 22): created PENDING at activation when depositPaise > 0, with
// the DEPOSIT invoice that collects it. `requiredPaise` is the lease's depositPaise, not a
// copy on the Deposit row (one source of truth, ARCHITECTURE §2).
export interface LeaseDeposit {
  id: string;
  status: DepositStatus;
  balancePaise: number;
  requiredPaise: number;
  invoiceId: string | null;
}

// The lease page's latest invoices with their summary (piece 20), and its latest payments
// (piece 25).
interface LeaseMoney extends LeaseInvoices {
  payments: PaymentListItem[]; // newest first; all of them: GET /payments?leaseId=
}

// Omit<LeaseView, 'tenants'> then `extends`: the detail has every list field, but its
// roster entries carry more (contact details and account status). `extends` two types at
// once: LeaseMoney adds the latest invoices and payments.
export interface LeaseDetail extends Omit<LeaseView, 'tenants'>, LeaseMoney {
  tenants: LeaseDetailMember[];
  noticePeriodDays: number;
  terms: string | null;
  endReason: string | null;
  endNote: string | null;
  activatedAt: Date | null;
  endedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  updatedAt: Date;
  // Both links carry what the page shows beside them, so neither needs another call.
  previousLease: {
    id: string;
    status: LeaseStatus;
    startDate: string; // YYYY-MM-DD, as the lease's own dates
    moveOutDate: string | null;
    endReason: LeaseEndReason | null;
  } | null;
  renewedBy: { id: string; status: LeaseStatus; startDate: string } | null; // not CANCELLED
  // A renewal draft only: the first day it can be activated (piece 28b), so the page can say
  // when instead of offering a button that would be refused. null on any other lease.
  activatableFrom: string | null;
  deposit: LeaseDeposit | null; // null until activation, and for a lease with no deposit
  allowedActions: LeaseAction[];
}

// What the Owner can do to a lease, named after the endpoints, so the UI shows the right
// buttons without copying the state machine (ARCHITECTURE §3.1). Derived from the status
// (plus one exception, a renewal draft's ACTIVATE, below): it says "cancel is possible in this status", not "activate will succeed" (a
// conditional refusal still comes back as an error). Each piece adds its action as the
// endpoint is built. Status only: a NOTICE lease past its
// move-out date still lists WITHDRAW_NOTICE (the click gets MOVE_OUT_PASSED), and a lease
// that already has a renewal draft still lists RENEW (the UI shows `renewedBy` instead), and
// an ENDED lease with an archived member still lists RAISE_CHARGE (the click gets ARCHIVED),
// and one with a renewal draft still lists END (the click gets RENEWAL_DRAFT_EXISTS).
export type LeaseAction =
  | 'UPDATE'
  | 'REPLACE_TENANTS'
  | 'CANCEL'
  | 'RECORD_NOTICE'
  | 'WITHDRAW_NOTICE'
  | 'END' // POST /leases/:id/end, after GET /leases/:id/end-preview (piece 26)
  | 'BACK_OUT' // POST /leases/:id/back-out, after GET /leases/:id/back-out-preview (piece 28d)
  | 'RENEW'
  | 'CHANGE_DEPOSIT' // POST /leases/:id/deposit-amount (piece 28e)
  | 'RAISE_CHARGE' // POST /invoices (piece 20)
  | 'GENERATE_RENT' // POST /invoices/generate (piece 21)
  | 'ACTIVATE' // POST /leases/:id/activate (piece 22)
  | 'REFUND_CREDIT'; // POST /leases/:id/credit/refunds (piece 27c); not from the status alone

// readonly T[]: an array that can't be changed (no push, no index assignment). This table
// is shared by every response, so code that edited one list in place would change it for
// all later requests; the views copy it instead. The Record over LeaseStatus means a new
// status that isn't listed here fails to compile.
const ALLOWED_ACTIONS: Record<LeaseStatus, readonly LeaseAction[]> = {
  DRAFT: ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE'],
  ACTIVE: [
    'RECORD_NOTICE',
    'END',
    'BACK_OUT',
    'RENEW',
    'CHANGE_DEPOSIT',
    'RAISE_CHARGE',
    'GENERATE_RENT',
  ],
  NOTICE: [
    'WITHDRAW_NOTICE',
    'END',
    'BACK_OUT',
    'RENEW',
    'CHANGE_DEPOSIT',
    'RAISE_CHARGE',
    'GENERATE_RENT',
  ],
  ENDED: ['RAISE_CHARGE', 'GENERATE_RENT'], // damages, or a charge or month missed before move-out
  CANCELLED: [],
};

// The status's actions, except those that also depend on today (a new array each time, so the
// shared table is never handed out):
// - A renewal draft lists ACTIVATE only when the lease it renews is still live and today is in
//   the activation window (piece 28b). Before it the page shows `activatableFrom` instead.
// - A live lease lists BACK_OUT up to its start day and END from its start day (piece 28d),
//   so both on the start day itself: before the start no last day can be recorded, and after
//   it they've lived there. The endpoints check the same dates.
function allowedActionsFor(row: LeaseDetailRow, today: Date): LeaseAction[] {
  const from = renewalActivatableFrom(row);
  const canActivate =
    row.previousLease === null ||
    (isLiveStatus(row.previousLease.status) && from !== null && today >= from);
  const hidden = new Set<LeaseAction>();
  if (!canActivate) {
    hidden.add('ACTIVATE');
  }
  if (today < row.startDate) {
    hidden.add('END');
  }
  if (today > row.startDate) {
    hidden.add('BACK_OUT');
  }
  return ALLOWED_ACTIONS[row.status].filter((action) => !hidden.has(action));
}

function renewalActivatableFrom(row: LeaseDetailRow): Date | null {
  return row.status === 'DRAFT' && row.previousLease !== null
    ? activatableFrom(row.startDate)
    : null;
}

// Credit with nowhere to go: the lease has ended, and its deposit is settled or never existed
// (while it's being settled, credit joins the deposit and is refunded from there). Unlike the
// status table above, this one is exact: the refund endpoint checks the same three things.
function canRefundCredit(row: {
  status: LeaseStatus;
  creditBalancePaise: number;
  deposit: { status: DepositStatus } | null;
}): boolean {
  return (
    row.status === 'ENDED' &&
    row.creditBalancePaise > 0 &&
    (row.deposit === null || row.deposit.status === 'SETTLED')
  );
}

function nullableDay(day: Date | null): string | null {
  return day === null ? null : toDateOnly(day);
}

function previousLeaseOf(row: LeaseDetailRow): LeaseDetail['previousLease'] {
  const previous = row.previousLease;
  return previous === null
    ? null
    : {
        ...previous,
        startDate: toDateOnly(previous.startDate),
        moveOutDate: nullableDay(previous.moveOutDate),
      };
}

function renewedByOf(row: LeaseDetailRow): LeaseDetail['renewedBy'] {
  const renewal = row.renewals[0];
  return renewal === undefined ? null : { ...renewal, startDate: toDateOnly(renewal.startDate) };
}

function toLeaseDetail(
  row: LeaseDetailRow,
  now: Date,
  today: Date,
  money: LeaseMoney,
): LeaseDetail {
  const tenants = row.tenants
    .map((m): LeaseDetailMember => ({
      id: m.tenant.id,
      name: m.tenant.user.name,
      role: m.role,
      email: m.tenant.user.email,
      phone: m.tenant.user.phone,
      accountStatus: accountStatus(m.tenant, now),
      archived: m.tenant.archivedAt !== null,
    }))
    .sort(rosterOrder);
  return {
    ...baseView(row),
    tenants,
    noticePeriodDays: row.noticePeriodDays,
    terms: row.terms,
    endReason: row.endReason,
    endNote: row.endNote,
    activatedAt: row.activatedAt,
    endedAt: row.endedAt,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    updatedAt: row.updatedAt,
    previousLease: previousLeaseOf(row),
    renewedBy: renewedByOf(row),
    activatableFrom: nullableDay(renewalActivatableFrom(row)),
    deposit: row.deposit === null ? null : { ...row.deposit, requiredPaise: row.depositPaise },
    allowedActions: [
      ...allowedActionsFor(row, today),
      ...(canRefundCredit(row) ? (['REFUND_CREDIT'] as const) : []),
    ],
    ...money,
  };
}

// ── Create ──

// Archived records are read-only, so nothing new may be attached to them (409 ARCHIVED).
// Pointed at the request field, so the form marks the right input.
function archivedAt(message: string, path: ErrorDetail['path']): AppError {
  return atField(new AppError(409, message, 'ARCHIVED'), path);
}

// One roster entry as the request gave it, with where it came from in the body.
interface RosterEntry {
  tenantId: string;
  role: LeaseTenantRole;
  path: ErrorDetail['path'];
}

function rosterOf(body: { primaryTenantId: string; coTenantIds: string[] }): RosterEntry[] {
  return [
    { tenantId: body.primaryTenantId, role: 'PRIMARY', path: ['primaryTenantId'] },
    ...body.coTenantIds.map((tenantId, index): RosterEntry => ({
      tenantId,
      role: 'CO_TENANT',
      path: ['coTenantIds', index],
    })),
  ];
}

// Locks the roster's Tenants FOR SHARE in id order (after the Flat lock, ARCHITECTURE §1)
// and refuses a missing or archived one, pointed at that entry's request field. Used by
// lease create and the roster replace.
async function lockRoster(tx: Prisma.TransactionClient, roster: RosterEntry[]): Promise<void> {
  const locked = await lockTenantsForShare(
    tx,
    roster.map((entry) => entry.tenantId),
  );
  // Map<K, V>: a lookup from tenant id to its locked row, so each roster entry (in the
  // order the request gave them) finds its row and, if something is wrong, its own path.
  const byId = new Map<string, RosterTenant>(locked.map((tenant) => [tenant.id, tenant]));
  for (const entry of roster) {
    const tenant = byId.get(entry.tenantId);
    if (tenant === undefined) {
      // Also the Owner's own user id: it has no Tenant row.
      throw atField(notFound('Tenant'), entry.path);
    }
    if (tenant.archivedAt !== null) {
      throw archivedAt(`${tenant.name} is archived. Unarchive them first.`, entry.path);
    }
  }
}

// Advice, not a refusal: several drafts may exist for a flat (the next tenant's, a
// renewal), and activation is what checks for a live lease (Phase 4). A renewal draft's
// own source doesn't count: activating the renewal is what ends it, so "can be activated
// only after it ends" would be wrong. Any other live lease still warns.
async function flatOccupiedWarning(
  tx: Prisma.TransactionClient,
  flat: { id: string; number: string },
  previousLeaseId: string | null,
): Promise<Warning[]> {
  const live = await tx.lease.findFirst({
    where: {
      flatId: flat.id,
      ...liveLeaseWhere,
      ...(previousLeaseId === null ? {} : { id: { not: previousLeaseId } }),
    },
    select: { status: true },
  });
  if (live === null) {
    return [];
  }
  return [
    {
      code: 'FLAT_OCCUPIED',
      message: `Flat ${flat.number} already has a live lease (${live.status}). This draft can be activated only after it ends.`,
    },
  ];
}

export async function createLease(
  body: CreateLeaseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  const roster = rosterOf(body);

  const { leaseId, warnings } = await prisma.$transaction(async (tx) => {
    // Lock order (ARCHITECTURE §1): the Flat, then the roster's Tenants in id order. Both
    // FOR SHARE: two drafts for one flat don't wait for each other, but an archive of the
    // flat or of a tenant waits for this lease to commit, and its guard then sees it.
    const flat = await lockFlatForShare(tx, body.flatId);
    if (!flat) {
      throw atField(notFound('Flat'), ['flatId']);
    }
    if (flat.archivedAt !== null) {
      throw archivedAt(`Flat ${flat.number} is archived. Unarchive it first.`, ['flatId']);
    }

    await lockRoster(tx, roster);

    const lease = await tx.lease.create({
      data: {
        flatId: body.flatId,
        status: 'DRAFT',
        startDate: body.startDate,
        endDate: body.endDate,
        monthlyRentPaise: body.monthlyRentPaise,
        depositPaise: body.depositPaise,
        noticePeriodDays: body.noticePeriodDays,
        terms: body.terms ?? null,
        tenants: { create: roster.map(({ tenantId, role }) => ({ tenantId, role })) },
      },
      select: { id: true },
    });

    const found = await flatOccupiedWarning(tx, { id: body.flatId, number: flat.number }, null);

    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'LEASE_CREATED',
      entityType: 'LEASE',
      entityId: lease.id,
      after: {
        flatId: body.flatId,
        status: 'DRAFT',
        startDate: toDateOnly(body.startDate),
        endDate: toDateOnly(body.endDate),
        monthlyRentPaise: body.monthlyRentPaise,
        depositPaise: body.depositPaise,
        noticePeriodDays: body.noticePeriodDays,
        terms: body.terms ?? null,
        tenants: roster.map(({ tenantId, role }) => ({ tenantId, role })),
      },
      ip,
    });
    return { leaseId: lease.id, warnings: found };
  });

  return { lease: await getLease(leaseId), warnings };
}

// ── Edit drafts ──

// Only a DRAFT can be edited, cancelled or activated (SPEC: the roster and terms freeze at
// ACTIVE).
// Called on the status read under the Lease lock, before anything else, so even an edit
// that would change nothing is refused on a lease that is no longer a draft.
export function assertDraft(
  status: LeaseStatus,
  action: 'edited' | 'cancelled' | 'activated',
): void {
  if (status === 'DRAFT') {
    return;
  }
  const message =
    status === 'CANCELLED' && action === 'cancelled'
      ? 'This lease is already cancelled.'
      : `This lease is ${status}. Only a DRAFT lease can be ${action}.`;
  throw new AppError(409, message, 'INVALID_STATUS');
}

// The terms PATCH can change, in the order the audit row lists them.
const TERM_KEYS = [
  'startDate',
  'endDate',
  'monthlyRentPaise',
  'depositPaise',
  'noticePeriodDays',
  'terms',
] as const satisfies readonly (keyof UpdateLeaseBody)[];

// How a term is written in the audit row and compared: dates as YYYY-MM-DD.
function termValue(value: Date | string | number | null): string | number | null {
  return value instanceof Date ? toDateOnly(value) : value;
}

// A PATCH that sends one date must still leave endDate ≥ startDate with the stored other
// date. Answered as a 400 in the Zod shape, pointed at the date that was sent, naming the
// stored one so the form message makes sense on its own. (Both sent: Zod checked them.)
function checkDatesAgainstStored(
  body: UpdateLeaseBody,
  stored: { startDate: Date; endDate: Date },
): void {
  if (body.startDate !== undefined && body.endDate !== undefined) {
    return;
  }
  if (body.startDate !== undefined && body.startDate > stored.endDate) {
    throw validationFailed([
      {
        path: ['startDate'],
        message: `Start date must be on or before the end date (${toDateOnly(stored.endDate)})`,
      },
    ]);
  }
  if (body.endDate !== undefined && body.endDate < stored.startDate) {
    throw validationFailed([
      {
        path: ['endDate'],
        message: `End date must be on or after the start date (${toDateOnly(stored.startDate)})`,
      },
    ]);
  }
}

// A renewal must start after the lease it renews started: activating it (Phase 4) ends that
// lease on the day before the renewal starts, and Lease_dates needs that day to be on or
// after the old lease's start. The old lease is never a DRAFT, so its dates are frozen and
// need no lock.
export async function checkRenewalStart(
  tx: Prisma.TransactionClient,
  startDate: Date,
  previousLeaseId: string,
): Promise<void> {
  const previous = await tx.lease.findUniqueOrThrow({
    where: { id: previousLeaseId },
    select: { startDate: true },
  });
  if (startDate <= previous.startDate) {
    throw validationFailed([
      {
        path: ['startDate'],
        message: `A renewal must start after the start date of the lease it renews (${toDateOnly(previous.startDate)})`,
      },
    ]);
  }
}

// PATCH /leases/:id. Only the Lease row changes, so only the Lease lock is taken (§1): one
// lock can't be part of a deadlock, and a tenant archive that holds this lease FOR SHARE
// just makes us wait (its guard sees the DRAFT and refuses).
export async function updateLease(
  leaseId: string,
  body: UpdateLeaseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  const warnings = await prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    assertDraft(locked.status, 'edited');

    const stored = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: {
        startDate: true,
        endDate: true,
        monthlyRentPaise: true,
        depositPaise: true,
        noticePeriodDays: true,
        terms: true,
        previousLeaseId: true,
        flat: { select: { id: true, number: true } },
      },
    });
    checkDatesAgainstStored(body, stored);
    if (body.startDate !== undefined && stored.previousLeaseId !== null) {
      await checkRenewalStart(tx, body.startDate, stored.previousLeaseId);
    }

    // Only the fields whose value really changes go in the audit row. Sending the stored
    // values back is a no-op: no write (updatedAt stays) and no audit row.
    const before: Record<string, string | number | null> = {};
    const after: Record<string, string | number | null> = {};
    for (const key of TERM_KEYS) {
      const sent = body[key];
      if (sent === undefined) {
        continue;
      }
      if (termValue(sent) !== termValue(stored[key])) {
        before[key] = termValue(stored[key]);
        after[key] = termValue(sent);
      }
    }
    if (Object.keys(after).length > 0) {
      await tx.lease.update({ where: { id: leaseId }, data: body });
      await recordAudit(tx, {
        actorType: claims.role,
        actorUserId: claims.userId,
        action: 'LEASE_UPDATED',
        entityType: 'LEASE',
        entityId: leaseId,
        before,
        after,
        ip,
      });
    }
    return flatOccupiedWarning(tx, stored.flat, stored.previousLeaseId);
  });
  return { lease: await getLease(leaseId), warnings };
}

// Roster rows for the audit row, in a fixed order: primary first, then by tenant id.
export function auditRoster(members: { tenantId: string; role: LeaseTenantRole }[]) {
  return members
    .map(({ tenantId, role }) => ({ tenantId, role }))
    .sort((a, b) =>
      a.role !== b.role
        ? ROLE_RANK[a.role] - ROLE_RANK[b.role]
        : a.tenantId < b.tenantId
          ? -1
          : a.tenantId > b.tenantId
            ? 1
            : 0,
    );
}

async function setRole(
  tx: Prisma.TransactionClient,
  leaseId: string,
  tenantIds: string[],
  role: LeaseTenantRole,
): Promise<void> {
  if (tenantIds.length > 0) {
    await tx.leaseTenant.updateMany({
      where: { leaseId, tenantId: { in: tenantIds } },
      data: { role },
    });
  }
}

// PUT /leases/:id/tenants. It adds people to a lease, so it follows §1 rules 1 and 2:
// Flat FOR SHARE → the NEW roster's Tenants FOR SHARE in id order → Lease FOR UPDATE.
// Removed members aren't locked: removing someone only makes their archive more allowed.
export async function replaceLeaseTenants(
  leaseId: string,
  body: ReplaceLeaseTenantsBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  // Unlocked read: 404, the flat (a lease's flat never changes, so it needs no lock to
  // trust), and an early status check, so a non-draft reports its status rather than a
  // problem with a name in the body. The status is checked again under the Lease lock.
  const found = await prisma.lease.findUnique({
    where: { id: leaseId },
    select: {
      status: true,
      previousLeaseId: true,
      flat: { select: { id: true, number: true } },
    },
  });
  if (!found) {
    throw notFound('Lease');
  }
  assertDraft(found.status, 'edited');
  const roster = rosterOf(body);

  const warnings = await prisma.$transaction(async (tx) => {
    // The flat lock isn't needed for correctness today (a DRAFT already blocks a flat
    // archive); it keeps the one lock order of §1 rule 2.
    await lockFlatForShare(tx, found.flat.id);
    await lockRoster(tx, roster);
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    assertDraft(locked.status, 'edited');

    // The current roster, read under the Lease lock: a roster change that committed while
    // we waited is what we diff against.
    const current = await tx.leaseTenant.findMany({
      where: { leaseId },
      select: { tenantId: true, role: true },
    });
    const hadRole = new Map(current.map((m) => [m.tenantId, m.role]));
    const wantedIds = new Set(roster.map((entry) => entry.tenantId));
    const removed = current.filter((m) => !wantedIds.has(m.tenantId)).map((m) => m.tenantId);
    const added = roster.filter((entry) => !hadRole.has(entry.tenantId));
    const roleChanged = roster.filter(
      (entry) => hadRole.has(entry.tenantId) && hadRole.get(entry.tenantId) !== entry.role,
    );

    if (removed.length > 0 || added.length > 0 || roleChanged.length > 0) {
      await tx.leaseTenant.deleteMany({ where: { leaseId, tenantId: { in: removed } } });
      // Demote before promote: LeaseTenant_one_primary is checked after every statement,
      // so promoting first would briefly make two PRIMARYs and fail.
      const demoted = roleChanged.filter((e) => e.role === 'CO_TENANT').map((e) => e.tenantId);
      const promoted = roleChanged.filter((e) => e.role === 'PRIMARY').map((e) => e.tenantId);
      await setRole(tx, leaseId, demoted, 'CO_TENANT');
      await setRole(tx, leaseId, promoted, 'PRIMARY');
      await tx.leaseTenant.createMany({
        data: added.map(({ tenantId, role }) => ({ leaseId, tenantId, role })),
      });
      await recordAudit(tx, {
        actorType: claims.role,
        actorUserId: claims.userId,
        action: 'LEASE_UPDATED',
        entityType: 'LEASE',
        entityId: leaseId,
        before: { tenants: auditRoster(current) },
        after: { tenants: auditRoster(roster) },
        ip,
      });
    }
    return flatOccupiedWarning(tx, found.flat, found.previousLeaseId);
  });
  return { lease: await getLease(leaseId), warnings };
}

// POST /leases/:id/cancel. DRAFT → CANCELLED, no money involved. Only the Lease lock: the
// status is the only change, and the roster stays for history. A cancelled draft no
// longer blocks a tenant or flat archive. The Owner can say why.
export async function cancelLease(
  leaseId: string,
  { reason }: CancelLeaseBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail }> {
  await prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    assertDraft(locked.status, 'cancelled');
    const now = new Date(); // read after the lock (§1)
    await tx.lease.update({
      where: { id: leaseId },
      data: { status: 'CANCELLED', cancelledAt: now, cancelReason: reason ?? null },
    });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'LEASE_CANCELLED',
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'DRAFT' },
      after: { status: 'CANCELLED', cancelledAt: now.toISOString() },
      reason: reason ?? null,
      ip,
    });
  });
  return { lease: await getLease(leaseId) };
}

// ── Notice ──

// "1 day", "30 days".
function dayCount(days: number): string {
  return days === 1 ? '1 day' : `${days} days`;
}

// Advice, not a refusal (§3.1): the tenant gives less notice than the lease asks for. The
// notice counts from today, the day the Owner records it. Exactly noticePeriodDays away is
// enough; a notice period of 0 never warns.
function shorterNoticeWarning(moveOutDate: Date, today: Date, noticePeriodDays: number): Warning[] {
  const earliest = addDays(today, noticePeriodDays);
  if (moveOutDate >= earliest) {
    return [];
  }
  const away = daysFrom(today, moveOutDate);
  return [
    {
      code: 'NOTICE_SHORTER_THAN_AGREED',
      message: `Move-out on ${toDateOnly(moveOutDate)} is ${away === 0 ? 'today' : `${dayCount(away)} away`}; the lease asks for ${noticePeriodDays === 1 ? "1 day's" : `${noticePeriodDays} days'`} notice (${toDateOnly(earliest)} or later).`,
    },
  ];
}

// POST /leases/:id/notice. ACTIVE → NOTICE with the tenant's last day. Only the Lease row
// changes, so only the Lease lock (§1 rule 4). Both statuses block a tenant or flat archive,
// so the order against an archive doesn't matter.
export async function recordNotice(
  leaseId: string,
  body: RecordNoticeBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  const { moveOutDate } = body;
  const warnings = await prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    if (locked.status !== 'ACTIVE') {
      throw new AppError(
        409,
        `This lease is ${locked.status}. Only an ACTIVE lease can be given notice.`,
        'INVALID_STATUS',
      );
    }
    const today = await ownerToday(tx); // read after the lock (§1)

    // The tenant can leave today (moveOutDate is their last billable day), not yesterday.
    if (moveOutDate < today) {
      throw validationFailed([
        {
          path: ['moveOutDate'],
          message: `Move-out date can't be before today (${toDateOnly(today)})`,
        },
      ]);
    }
    const stored = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { startDate: true, noticePeriodDays: true },
    });
    // Only possible for a lease activated ahead of a future start. (The DB CHECK
    // Lease_dates is the backstop.) No rule against endDate: leaving before it is an early
    // exit, after it ends a holdover, and both are normal.
    if (moveOutDate < stored.startDate) {
      throw validationFailed([
        {
          path: ['moveOutDate'],
          message: `Move-out date must be on or after the start date (${toDateOnly(stored.startDate)})`,
        },
      ]);
    }

    await tx.lease.update({ where: { id: leaseId }, data: { status: 'NOTICE', moveOutDate } });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'LEASE_NOTICE_RECORDED',
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'ACTIVE', moveOutDate: null },
      after: { status: 'NOTICE', moveOutDate: toDateOnly(moveOutDate) },
      ip,
    });
    return shorterNoticeWarning(moveOutDate, today, stored.noticePeriodDays);
  });
  return { lease: await getLease(leaseId), warnings };
}

// POST /leases/:id/withdraw-notice. NOTICE → ACTIVE: the tenant stays after all. Allowed up
// to and including the move-out day (they're still in the flat on their last day); from
// the next day the notice stands, because billing stops after moveOutDate and the tenant has
// normally left.
//
// If this month's rent was billed only to the noticed day, the rest of the month is now owed
// but nothing will ever bill it (the month has its one RENT invoice), so the response says so.
export async function withdrawNotice(
  leaseId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  const warnings = await prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    if (locked.status !== 'NOTICE') {
      throw new AppError(
        409,
        `This lease is ${locked.status}. Only a lease under notice can have its notice withdrawn.`,
        'INVALID_STATUS',
      );
    }
    const today = await ownerToday(tx); // read after the lock (§1)
    const { moveOutDate } = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { moveOutDate: true },
    });
    if (moveOutDate !== null && today > moveOutDate) {
      throw new AppError(
        409,
        `The move-out date (${toDateOnly(moveOutDate)}) has passed, so the notice can't be withdrawn. If the tenants have left, end the lease. If they stayed on, end it with their actual last day once they leave.`,
        'MOVE_OUT_PASSED',
      );
    }

    await tx.lease.update({
      where: { id: leaseId },
      data: { status: 'ACTIVE', moveOutDate: null },
    });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'LEASE_NOTICE_WITHDRAWN',
      entityType: 'LEASE',
      entityId: leaseId,
      before: {
        status: 'NOTICE',
        moveOutDate: moveOutDate === null ? null : toDateOnly(moveOutDate),
      },
      after: { status: 'ACTIVE', moveOutDate: null },
      ip,
    });
    return billedShortWarnings(tx, leaseId, { today, lastDay: null });
  });
  return { lease: await getLease(leaseId), warnings };
}

// POST /leases/:id/move-out-date (group H): the tenant leaves on another day than the notice
// says. The lease stays in NOTICE. Before this, the Owner had to withdraw the notice and record
// a new one, and between the two the lease looked as if nobody was leaving.
//
// Up to and including the noticed day, as for withdrawing. After it, the tenants have left (end
// the lease with the actual day) or stayed on (the same, once they leave), and moving the date
// back into the future would start billing days again that nobody billed.
export async function changeMoveOutDate(
  leaseId: string,
  { moveOutDate }: RecordNoticeBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  const warnings = await prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    if (!locked) {
      throw notFound('Lease');
    }
    const stored = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { startDate: true, noticePeriodDays: true, moveOutDate: true },
    });
    const before = stored.moveOutDate;
    if (locked.status !== 'NOTICE' || before === null) {
      throw new AppError(
        409,
        `This lease is ${locked.status}. Only a lease under notice has a move-out date to change.`,
        'INVALID_STATUS',
      );
    }
    const today = await ownerToday(tx); // read after the lock (§1)
    if (today > before) {
      throw new AppError(
        409,
        `The move-out date (${toDateOnly(before)}) has passed, so it can't be changed. If the tenants have left, end the lease. If they stayed on, end it with their actual last day once they leave.`,
        'MOVE_OUT_PASSED',
      );
    }
    const refuse = (message: string) => validationFailed([{ path: ['moveOutDate'], message }]);
    if (moveOutDate < today) {
      throw refuse(`Move-out date can't be before today (${toDateOnly(today)})`);
    }
    if (moveOutDate < stored.startDate) {
      throw refuse(
        `Move-out date must be on or after the start date (${toDateOnly(stored.startDate)})`,
      );
    }
    if (moveOutDate.getTime() === before.getTime()) {
      throw refuse(`The move-out date is already ${toDateOnly(before)}`);
    }

    await tx.lease.update({ where: { id: leaseId }, data: { moveOutDate } });
    // The notice's own action: it's the notice, recorded again with another day.
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'LEASE_NOTICE_RECORDED',
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'NOTICE', moveOutDate: toDateOnly(before) },
      after: { status: 'NOTICE', moveOutDate: toDateOnly(moveOutDate) },
      ip,
    });
    // Earlier: less notice than the first time, so the advice may apply now. Later: this month
    // may be billed only to the old day.
    return moveOutDate < before
      ? shorterNoticeWarning(moveOutDate, today, stored.noticePeriodDays)
      : billedShortWarnings(tx, leaseId, { today, lastDay: moveOutDate });
  });
  return { lease: await getLease(leaseId), warnings };
}

// This month's rent invoice, if it stops before the days now owed do: to `lastDay`, or to the
// month's end when there's no last day.
async function billedShortWarnings(
  tx: Prisma.TransactionClient,
  leaseId: string,
  { today, lastDay }: { today: Date; lastDay: Date | null },
): Promise<Warning[]> {
  const lease = await readMoveOut(tx, leaseId);
  const month = firstDayOfMonth(today);
  const invoice = lease?.rentInvoices.find(
    ({ periodStart }) => periodStart >= month && periodStart <= lastDayOfMonth(month),
  );
  if (!lease || !invoice) {
    return [];
  }
  const short = shortfallOf(lease, lastDay, invoice);
  return short === null ? [] : [billedShortWarning(invoice, short)];
}

// ── Renew ──

// Only a live lease can be renewed. A DRAFT is edited instead; an ENDED one has its deposit
// settled or settling, so a returning tenant gets a new lease (POST /leases).
function assertRenewable(status: LeaseStatus): void {
  if (status === 'ACTIVE' || status === 'NOTICE') {
    return;
  }
  throw new AppError(
    409,
    `This lease is ${status}. Only an ACTIVE lease or one under notice can be renewed.`,
    'INVALID_STATUS',
  );
}

// The database's backstop (Lease_one_renewal_per_lease): reached only if two renewals got
// past the check under the Lease lock, which the lock prevents. Same code as that check,
// so the UI has one branch; its own message, so tests can tell which layer refused.
function isRenewalTaken(err: unknown): boolean {
  return uniqueViolationIndex(err) === 'Lease_one_renewal_per_lease';
}

// POST /leases/:id/renew. A new DRAFT on the same flat that copies the lease's terms and
// roster, with previousLeaseId pointing at it. Its terms and roster are then edited like any
// draft (PATCH, PUT). Activating it, which ends this lease and moves the deposit and credit
// across, is Phase 4. The source lease itself doesn't change.
//
// It adds tenants to a lease, so it follows §1 rules 1 and 2: Flat FOR SHARE → the roster's
// Tenants FOR SHARE in id order → the source Lease FOR UPDATE. A tenant archive holds a
// Tenant and then wants that tenant's Leases, so taking the Lease before the Tenants would
// deadlock with it. The Lease is FOR UPDATE although renew doesn't change it: two renews of
// one lease queue on it, and the second then sees the first's draft.
export async function renewLease(
  leaseId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ lease: LeaseDetail; warnings: Warning[] }> {
  // Unlocked read: 404, the flat and the roster to lock, and an early status check (a
  // refusal needs no locks). Safe to trust once the status is checked again under the
  // Lease lock: the flat and roster of an ACTIVE or NOTICE lease are frozen, and the only
  // way out of those statuses is ENDED, which is final.
  const found = await prisma.lease.findUnique({
    where: { id: leaseId },
    select: {
      status: true,
      flat: { select: { id: true, number: true } },
      tenants: { select: { tenantId: true, role: true } },
    },
  });
  if (!found) {
    throw notFound('Lease');
  }
  assertRenewable(found.status);
  // The copied roster isn't in the request, so a problem with it is reported without a
  // field path ([]). It can't happen today: a live lease blocks its tenants' archive.
  const roster = found.tenants.map(({ tenantId, role }): RosterEntry => ({
    tenantId,
    role,
    path: [],
  }));

  let result: { renewalId: string; warnings: Warning[] };
  try {
    result = await prisma.$transaction(async (tx) => {
      // The flat lock isn't needed for correctness today (a live lease already blocks a
      // flat archive); it keeps the one lock order of §1 rule 2.
      await lockFlatForShare(tx, found.flat.id);
      await lockRoster(tx, roster);
      const locked = await lockLeaseForUpdate(tx, leaseId);
      if (!locked) {
        throw notFound('Lease');
      }
      assertRenewable(locked.status);

      const existing = await tx.lease.findFirst({
        where: { previousLeaseId: leaseId, status: { not: 'CANCELLED' } },
        select: { id: true },
      });
      if (existing) {
        throw new AppError(
          409,
          'This lease already has a renewal draft. Edit that draft, or cancel it to start a new one.',
          'ALREADY_RENEWED',
        );
      }

      // Read under the lock: notice and withdraw can change moveOutDate.
      const source = await tx.lease.findUniqueOrThrow({
        where: { id: leaseId },
        select: {
          startDate: true,
          endDate: true,
          moveOutDate: true,
          monthlyRentPaise: true,
          depositPaise: true,
          noticePeriodDays: true,
          terms: true,
        },
      });
      // The renewal starts the day after this lease's last day: the move-out date under
      // notice, else the end of the term (even if that's past, for a holdover; the Owner can
      // change it). Activation ends this lease the day before the renewal starts, so there's
      // no gap and no overlap.
      const lastDay =
        locked.status === 'NOTICE' ? (source.moveOutDate ?? source.endDate) : source.endDate;
      const startDate = addDays(lastDay, 1);
      const endDate = renewalEnd(source, startDate);

      const renewal = await tx.lease.create({
        data: {
          flatId: found.flat.id,
          status: 'DRAFT',
          startDate,
          endDate,
          monthlyRentPaise: source.monthlyRentPaise,
          depositPaise: source.depositPaise,
          noticePeriodDays: source.noticePeriodDays,
          terms: source.terms,
          previousLeaseId: leaseId,
          tenants: { create: roster.map(({ tenantId, role }) => ({ tenantId, role })) },
        },
        select: { id: true },
      });

      await recordAudit(tx, {
        actorType: claims.role,
        actorUserId: claims.userId,
        action: 'LEASE_CREATED',
        entityType: 'LEASE',
        entityId: renewal.id,
        after: {
          flatId: found.flat.id,
          status: 'DRAFT',
          startDate: toDateOnly(startDate),
          endDate: toDateOnly(endDate),
          monthlyRentPaise: source.monthlyRentPaise,
          depositPaise: source.depositPaise,
          noticePeriodDays: source.noticePeriodDays,
          terms: source.terms,
          tenants: auditRoster(roster),
          previousLeaseId: leaseId,
        },
        ip,
      });
      const warnings = await flatOccupiedWarning(tx, found.flat, leaseId);
      return { renewalId: renewal.id, warnings };
    });
  } catch (err) {
    if (isRenewalTaken(err)) {
      throw new AppError(
        409,
        'This lease was renewed a moment ago. Reload it to see the renewal.',
        'ALREADY_RENEWED',
      );
    }
    throw err;
  }
  return { lease: await getLease(result.renewalId), warnings: result.warnings };
}

// ── Read ──

export async function listLeases(query: ListLeasesQuery): Promise<Page<LeaseListItem>> {
  const settings = await readBillingSettings(prisma);
  const now = new Date();
  const rows = await prisma.lease.findMany({
    where: { AND: [leaseWhere(query, settings, now), pageWhere(query.cursor)] },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    include: leaseListInclude,
  });
  const page = toPage(rows, query.limit);
  const items = page.items.map(toLeaseView);
  if (query.rentUnbilled !== true) {
    return { items, nextCursor: page.nextCursor };
  }
  const months = await unbilledMonthsOf(
    items.map((lease) => lease.id),
    monthsDue(todayIn(settings.timezone, now), settings.invoiceGenerationDay),
  );
  return {
    items: items.map((lease) => ({ ...lease, unbilledMonths: months.get(lease.id) ?? [] })),
    nextCursor: page.nextCursor,
  };
}

// Which of `months` each of these leases is missing, as "2026-12". One query per month (two at
// most), whatever the number of leases.
async function unbilledMonthsOf(
  leaseIds: string[],
  months: readonly Date[],
): Promise<Map<string, string[]>> {
  const missing = new Map<string, string[]>();
  for (const month of months) {
    const leases = await prisma.lease.findMany({
      where: { AND: [{ id: { in: leaseIds } }, unbilledIn(month)] },
      select: { id: true },
    });
    for (const { id } of leases) {
      missing.set(id, [...(missing.get(id) ?? []), toMonthString(month)]);
    }
  }
  return missing;
}

export async function getLease(id: string): Promise<LeaseDetail> {
  const row = await prisma.lease.findUnique({ where: { id }, include: leaseDetailInclude });
  if (!row) {
    throw notFound('Lease');
  }
  const now = new Date();
  const [invoices, payments, today] = await Promise.all([
    leaseInvoices(id),
    leasePayments(id),
    ownerToday(prisma, now),
  ]);
  return toLeaseDetail(row, now, today, { ...invoices, payments });
}
