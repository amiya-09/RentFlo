import { expect } from 'vitest';
import type { LeaseStatus, LeaseTenantRole } from '../../generated/prisma/enums.js';
import { prisma } from '../lib/prisma.js';
import {
  api,
  leaseFixtureData,
  newBuilding,
  newFlat,
  newFloor,
  type LeaseFixture,
} from './propertyHelpers.js';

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

// A lease inserted directly, with its roster (LeaseTenant rows), for statuses the API can't
// produce yet. The fields follow what activate and end will set (propertyHelpers'
// leaseFixtureData); `fixture` overrides the dates and terms.
export async function addLeaseWithRoster(
  flatId: string,
  status: LeaseStatus,
  members: { tenantId: string; role: LeaseTenantRole }[],
  fixture: LeaseFixture = {},
): Promise<string> {
  const lease = await prisma.lease.create({
    data: { flatId, ...leaseFixtureData(status, fixture), tenants: { create: members } },
  });
  return lease.id;
}

// A tenant with no invite sent. Returns the Tenant id.
export async function newTenant(owner: string, name: string, email: string): Promise<string> {
  const res = await api(owner).post('/tenants', { name, email, sendInvite: false });
  expect(res.status).toBe(201);
  return res.body.tenant.id;
}

// A valid POST /leases body; `extra` overrides or adds fields.
export function leaseBody(flatId: string, primaryTenantId: string, extra: object = {}) {
  return {
    flatId,
    primaryTenantId,
    startDate: '2026-07-01',
    endDate: '2027-05-31',
    monthlyRentPaise: 2_500_000,
    depositPaise: 5_000_000,
    ...extra,
  };
}

export function createLease(owner: string, body: object) {
  return api(owner).post('/leases', body);
}

// The error body for a refusal about one request field.
export function fieldError(code: string, message: string, path: (string | number)[]) {
  return { code, message, details: [{ path, message }] };
}
