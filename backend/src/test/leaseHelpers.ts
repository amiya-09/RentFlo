import type { LeaseStatus, LeaseTenantRole } from '../../generated/prisma/enums.js';
import { prisma } from '../lib/prisma.js';
import { newBuilding, newFlat, newFloor } from './propertyHelpers.js';

// Shared by the tenant-archival and lease test files.

// Sunrise Apartments, floor 1, flats 101, 102, ... Returns the flat ids in that order.
export async function flatsOnOneFloor(owner: string, count: number): Promise<string[]> {
  const buildingId = await newBuilding(owner);
  const floorId = await newFloor(owner, buildingId, { number: 1 });
  const ids: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    ids.push(await newFlat(owner, floorId, { number: String(100 + i) }));
  }
  return ids;
}

// A lease inserted directly, with its roster (LeaseTenant rows). Lease_money needs rent > 0
// and Lease_dates needs end >= start. propertyHelpers' addLease makes one with no roster.
export async function addLeaseWithRoster(
  flatId: string,
  status: LeaseStatus,
  members: { tenantId: string; role: LeaseTenantRole }[],
): Promise<string> {
  const lease = await prisma.lease.create({
    data: {
      flatId,
      status,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-11-30'),
      monthlyRentPaise: 1_500_000,
      tenants: { create: members },
    },
  });
  return lease.id;
}
