import type { Building, BuildingDetail, Floor } from '@/api/property';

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
