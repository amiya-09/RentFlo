import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus, LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound, type ErrorDetail } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { toDateOnly } from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { liveLeaseWhere } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantsForShare, type RosterTenant } from '../../lib/tenantLocks.js';
import type { Warning } from '../../lib/warnings.js';
import { lockFlatForShare } from '../property/property.locks.js';
import { accountStatus, tenantInclude, type AccountStatus } from '../tenants/tenants.service.js';
import type { CreateLeaseBody, ListLeasesQuery } from './leases.schemas.js';

// Leases, Phase 3 (ARCHITECTURE §3.1, §5 "Lease drafts"). Owner-only (router guard).
// Piece 13: create a DRAFT with its roster, list and read. Activate and end come in Phase 4,
// with invoice issuance.

// ── Views ──

// Where the flat is, in every lease read: enough for a list row to show "101, floor 1,
// Sunrise Apartments" and link to each, without another request.
const flatSelect = {
  select: {
    id: true,
    number: true,
    floor: {
      select: {
        id: true,
        number: true,
        label: true,
        building: { select: { id: true, name: true } },
      },
    },
  },
} satisfies Prisma.FlatDefaultArgs;

const leaseListInclude = {
  flat: flatSelect,
  tenants: {
    select: { role: true, tenant: { select: { id: true, user: { select: { name: true } } } } },
  },
} satisfies Prisma.LeaseInclude;

const leaseDetailInclude = {
  flat: flatSelect,
  tenants: { select: { role: true, tenant: { include: tenantInclude } } },
  previousLease: { select: { id: true, status: true } },
  renewedBy: { select: { id: true, status: true } },
} satisfies Prisma.LeaseInclude;

type LeaseListRow = Prisma.LeaseGetPayload<{ include: typeof leaseListInclude }>;
type LeaseDetailRow = Prisma.LeaseGetPayload<{ include: typeof leaseDetailInclude }>;

export interface LeaseMember {
  id: string; // the Tenant id
  name: string;
  role: LeaseTenantRole;
}

export interface LeaseView {
  id: string;
  status: LeaseStatus;
  startDate: string; // YYYY-MM-DD
  endDate: string;
  moveOutDate: string | null;
  monthlyRentPaise: number;
  depositPaise: number;
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  tenants: LeaseMember[]; // primary first, then by name
  memberCount: number;
  previousLeaseId: string | null;
  createdAt: Date;
}

export interface LeaseDetailMember extends LeaseMember {
  email: string;
  phone: string | null;
  accountStatus: AccountStatus; // e.g. INVITE_PENDING: a badge on the roster
  archived: boolean;
}

// Omit<LeaseView, 'tenants'> then `extends`: the detail has every list field, but its
// roster entries carry more (contact details and account status).
export interface LeaseDetail extends Omit<LeaseView, 'tenants'> {
  tenants: LeaseDetailMember[];
  noticePeriodDays: number;
  terms: string | null;
  endReason: string | null;
  endNote: string | null;
  activatedAt: Date | null;
  endedAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
  previousLease: { id: string; status: LeaseStatus } | null;
  renewedBy: { id: string; status: LeaseStatus } | null;
}

// Roster order, stated explicitly: PRIMARY first, then by name (ignoring case), then by
// tenant id so two people with the same name always come out the same way. Not sorted in
// SQL by `role`: Postgres orders an enum by its declaration order, which would make
// "primary first" an accident of how the enum happens to be written. A Record keyed by the
// union means adding a role without ranking it fails to compile.
const ROLE_RANK = { PRIMARY: 0, CO_TENANT: 1 } satisfies Record<LeaseTenantRole, number>;

function rosterOrder(a: LeaseMember, b: LeaseMember): number {
  if (a.role !== b.role) {
    return ROLE_RANK[a.role] - ROLE_RANK[b.role];
  }
  const byName = a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  if (byName !== 0) {
    return byName;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function placeOf(row: LeaseListRow | LeaseDetailRow) {
  const { floor } = row.flat;
  return {
    flat: { id: row.flat.id, number: row.flat.number },
    floor: { id: floor.id, number: floor.number, label: floor.label },
    building: { id: floor.building.id, name: floor.building.name },
  };
}

function baseView(row: LeaseListRow | LeaseDetailRow): Omit<LeaseView, 'tenants'> {
  return {
    id: row.id,
    status: row.status,
    startDate: toDateOnly(row.startDate),
    endDate: toDateOnly(row.endDate),
    moveOutDate: row.moveOutDate === null ? null : toDateOnly(row.moveOutDate),
    monthlyRentPaise: row.monthlyRentPaise,
    depositPaise: row.depositPaise,
    ...placeOf(row),
    memberCount: row.tenants.length,
    previousLeaseId: row.previousLeaseId,
    createdAt: row.createdAt,
  };
}

function toLeaseView(row: LeaseListRow): LeaseView {
  const tenants = row.tenants
    .map((m) => ({ id: m.tenant.id, name: m.tenant.user.name, role: m.role }))
    .sort(rosterOrder);
  return { ...baseView(row), tenants };
}

function toLeaseDetail(row: LeaseDetailRow, now: Date): LeaseDetail {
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
    updatedAt: row.updatedAt,
    previousLease: row.previousLease,
    renewedBy: row.renewedBy,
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
// renewal), and activation is what checks for a live lease (Phase 4).
async function flatOccupiedWarning(
  tx: Prisma.TransactionClient,
  flat: { id: string; number: string },
): Promise<Warning[]> {
  const live = await tx.lease.findFirst({
    where: { flatId: flat.id, ...liveLeaseWhere },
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

    const found = await flatOccupiedWarning(tx, { id: body.flatId, number: flat.number });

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

// ── Read ──

export async function listLeases(query: ListLeasesQuery): Promise<Page<LeaseView>> {
  const rows = await prisma.lease.findMany({
    where: {
      AND: [
        query.status === undefined ? {} : { status: query.status },
        query.flatId === undefined ? {} : { flatId: query.flatId },
        // Any roster member: EXISTS on LeaseTenant, served by its tenantId index.
        query.tenantId === undefined ? {} : { tenants: { some: { tenantId: query.tenantId } } },
        pageWhere(query.cursor),
      ],
    },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    include: leaseListInclude,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toLeaseView), nextCursor: page.nextCursor };
}

export async function getLease(id: string): Promise<LeaseDetail> {
  const row = await prisma.lease.findUnique({ where: { id }, include: leaseDetailInclude });
  if (!row) {
    throw notFound('Lease');
  }
  return toLeaseDetail(row, new Date());
}
