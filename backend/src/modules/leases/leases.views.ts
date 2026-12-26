import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus, LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';

// The lease list view (LeaseView), shared by GET /leases and, from piece 17, the flat and
// tenant pages. Its own module because tenants.service will need it, and leases.service
// already imports tenants.service (for the detail's account status): importing back from
// there would make the two modules depend on each other. This module imports nothing from
// tenants, so the detail view stays in leases.service.

// Where the flat is, in every lease read: enough for a list row to show "101, floor 1,
// Sunrise Apartments" and link to each, without another request.
export const flatSelect = {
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

export const leaseListInclude = {
  flat: flatSelect,
  tenants: {
    select: { role: true, tenant: { select: { id: true, user: { select: { name: true } } } } },
  },
} satisfies Prisma.LeaseInclude;

export type LeaseListRow = Prisma.LeaseGetPayload<{ include: typeof leaseListInclude }>;

// What baseView reads: a list row without its roster type, plus "some roster" to count.
// A structural type, so the detail row (leases.service.ts), whose roster entries carry
// more, fits too without this module knowing the detail's include.
export type LeaseRowBase = Omit<LeaseListRow, 'tenants'> & { tenants: readonly unknown[] };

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
  creditBalancePaise: number; // unspent lease credit; the statement is GET /leases/:id/credit
  previousLeaseId: string | null;
  createdAt: Date;
}

// A row of GET /leases. `unbilledMonths` only with ?rentUnbilled=true (piece 50): the months it's
// listed for, as "2026-12", oldest first.
export interface LeaseListItem extends LeaseView {
  unbilledMonths?: string[];
}

// Roster order, stated explicitly: PRIMARY first, then by name (ignoring case), then by
// tenant id so two people with the same name always come out the same way. Not sorted in
// SQL by `role`: Postgres orders an enum by its declaration order, which would make
// "primary first" an accident of how the enum happens to be written. A Record keyed by the
// union means adding a role without ranking it fails to compile.
export const ROLE_RANK = { PRIMARY: 0, CO_TENANT: 1 } satisfies Record<LeaseTenantRole, number>;

export function rosterOrder(a: LeaseMember, b: LeaseMember): number {
  if (a.role !== b.role) {
    return ROLE_RANK[a.role] - ROLE_RANK[b.role];
  }
  const byName = a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  if (byName !== 0) {
    return byName;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function placeOf(row: LeaseRowBase) {
  const { floor } = row.flat;
  return {
    flat: { id: row.flat.id, number: row.flat.number },
    floor: { id: floor.id, number: floor.number, label: floor.label },
    building: { id: floor.building.id, name: floor.building.name },
  };
}

// Every list field except the roster, whose entries differ between list and detail.
export function baseView(row: LeaseRowBase): Omit<LeaseView, 'tenants'> {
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
    creditBalancePaise: row.creditBalancePaise,
    previousLeaseId: row.previousLeaseId,
    createdAt: row.createdAt,
  };
}

// A roster loaded with leaseListInclude's `tenants`, as LeaseMembers in roster order. Also
// used by the flat list's current-lease summary, which loads the same roster.
export function toLeaseMembers(tenants: LeaseListRow['tenants']): LeaseMember[] {
  return tenants
    .map((m) => ({ id: m.tenant.id, name: m.tenant.user.name, role: m.role }))
    .sort(rosterOrder);
}

export function toLeaseView(row: LeaseListRow): LeaseView {
  return { ...baseView(row), tenants: toLeaseMembers(row.tenants) };
}
