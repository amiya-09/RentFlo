import type { Prisma } from '../../generated/prisma/client.js';
import type { LeaseStatus } from '../../generated/prisma/enums.js';

// Occupancy is derived, never stored (ARCHITECTURE §5 "Flats"): a flat is occupied while
// it has a live lease. Lease_one_live_per_flat guarantees at most one live lease per flat.
//
// `as const` makes this a read-only tuple of exactly 'ACTIVE' and 'NOTICE' rather than a
// string[], so the exact values are part of the type. `satisfies` checks every entry is a
// real LeaseStatus (a typo such as 'ACTVE' fails to compile) without widening the type
// the way `: LeaseStatus[]` would.
export const LIVE_LEASE_STATUSES = ['ACTIVE', 'NOTICE'] as const satisfies readonly LeaseStatus[];

// Leases that stop a building, floor or flat being archived (SPEC rule 6): the live ones
// plus DRAFT, which would otherwise be activated on an archived flat.
export const ARCHIVE_BLOCKING_LEASE_STATUSES = [
  ...LIVE_LEASE_STATUSES,
  'DRAFT',
] as const satisfies readonly LeaseStatus[];

// "A lease whose status is live", for `some`/`none` filters and filtered counts.
// (Prisma wants a mutable array, hence the copy.)
export const liveLeaseWhere: Prisma.LeaseWhereInput = {
  status: { in: [...LIVE_LEASE_STATUSES] },
};

// Whether one lease is live, from the same list as the filters above.
export function isLiveStatus(status: LeaseStatus): boolean {
  return LIVE_LEASE_STATUSES.some((live) => live === status);
}

export type Occupancy = 'vacant' | 'occupied';

// The `where` piece for ?occupancy=. Prisma turns `some` into EXISTS (...) and `none` into
// NOT EXISTS (...) on Lease, served by the Lease(flatId, status) index. `none` is the right
// test for vacant: it also matches flats with no leases at all, which
// `some: { status: { notIn: LIVE } }` would miss.
//
// Typed with Prisma's generated input type, so each filter is checked where it's built.
export function occupancyWhere(occupancy: Occupancy | undefined): Prisma.FlatWhereInput {
  if (occupancy === 'occupied') {
    return { leases: { some: liveLeaseWhere } };
  }
  if (occupancy === 'vacant') {
    return { leases: { none: liveLeaseWhere } };
  }
  return {};
}
