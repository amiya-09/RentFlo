import type { TenantDetail } from '@/api/tenants';
import type { Lease } from '@/api/leases';
import type { Building, BuildingDetail, Flat, FlatDetail, Floor } from '@/api/property';

// Typed factories for API rows (ARCHITECTURE §8 Testing): a test names only what matters to
// it, and a change to a type in src/api/ breaks every test built on that shape, which is how
// drift from the backend's views shows up.

export const BUILDING_ID = '0190b5a0-0000-7000-8000-00000000b001';

export function aBuilding(overrides: Partial<Building> = {}): Building {
  return {
    id: BUILDING_ID,
    name: 'Sunrise Apartments',
    addressLine1: '12 MG Road',
    addressLine2: null,
    city: 'Pune',
    state: 'Maharashtra',
    pincode: '411001',
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

export function aFloor(overrides: Partial<Floor> = {}): Floor {
  const number = overrides.number ?? 1;
  return {
    id: `0190b5a0-0000-7000-8000-0000000f${String(number + 100).padStart(4, '0')}`,
    buildingId: BUILDING_ID,
    number,
    label: null,
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

export function aBuildingDetail(
  building: Partial<Building> = {},
  floors: Floor[] = [],
): BuildingDetail {
  return { building: aBuilding(building), floors };
}

export const FLAT_ID = '0190b5a0-0000-7000-8000-00000000a101';

export function aFlat(overrides: Partial<Flat> = {}): Flat {
  const floor = aFloor();
  return {
    id: FLAT_ID,
    floorId: floor.id,
    number: '101',
    bedrooms: null,
    areaSqft: null,
    defaultRentPaise: null,
    defaultDepositPaise: null,
    notes: null,
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    occupied: false,
    floor: { id: floor.id, number: floor.number, label: floor.label },
    building: { id: BUILDING_ID, name: 'Sunrise Apartments' },
    ...overrides,
  };
}

export function aLease(overrides: Partial<Lease> = {}): Lease {
  const { floor, building } = aFlat();
  return {
    id: '0190b5a0-0000-7000-8000-00000000c001',
    status: 'ACTIVE',
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    moveOutDate: null,
    monthlyRentPaise: 1_500_000,
    depositPaise: 3_000_000,
    flat: { id: FLAT_ID, number: '101' },
    floor,
    building,
    tenants: [
      { id: '0190b5a0-0000-7000-8000-00000000d001', name: 'Priya Sharma', role: 'PRIMARY' },
    ],
    memberCount: 1,
    creditBalancePaise: 0,
    previousLeaseId: null,
    createdAt: '2025-12-20T10:00:00.000Z',
    ...overrides,
  };
}

export function aFlatDetail(flat: Partial<Flat> = {}, leaseHistory: Lease[] = []): FlatDetail {
  const row = aFlat(flat);
  const currentLease =
    leaseHistory.find((lease) => lease.status === 'ACTIVE' || lease.status === 'NOTICE') ?? null;
  return {
    flat: { ...row, occupied: currentLease !== null },
    floor: { ...row.floor, archivedAt: null },
    building: { ...row.building, archivedAt: null },
    occupied: currentLease !== null,
    currentLease,
    leaseHistory,
  };
}

export const TENANT_ID = '0190b5a0-0000-7000-8000-00000000d001';

// Invited, and not yet accepted.
export function aTenant(overrides: Partial<TenantDetail> = {}): TenantDetail {
  return {
    id: TENANT_ID,
    userId: '0190b5a0-0000-7000-8000-000000000002',
    name: 'Priya Sharma',
    email: 'priya@example.com',
    phone: '+919876543210',
    loginEnabled: true,
    hasPassword: false,
    accountStatus: 'INVITE_PENDING',
    archivedAt: null,
    createdAt: '2026-12-20T10:00:00.000Z',
    alternatePhone: null,
    permanentAddress: null,
    occupation: null,
    emergencyContactName: null,
    emergencyContactPhone: null,
    notes: null,
    lastLoginAt: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    invite: { expiresAt: '2026-12-31T20:00:00.000Z' },
    ...overrides,
  };
}
