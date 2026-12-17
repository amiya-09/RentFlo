import request from 'supertest';
import { expect } from 'vitest';
import type { LeaseStatus } from '../../generated/prisma/enums.js';
import { app } from '../app.js';
import { signAccessToken } from '../lib/jwt.js';
import { fromDateOnly } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';
import { createUser } from './authHelpers.js';

// Shared by the property route test files (buildings, floors, flats, archival). They run the real
// app against the test Postgres (src/test/setup.ts empties it before each test).

export const VALID_BUILDING = {
  name: 'Sunrise Apartments',
  addressLine1: '12 MG Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  pincode: '560001',
};

export async function ownerToken(): Promise<string> {
  const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

// Owner-authenticated requests.
export function api(token: string) {
  const auth = { Authorization: `Bearer ${token}` };
  return {
    get: (path: string) => request(app).get(`/api/v1${path}`).set(auth),
    post: (path: string, body: object) => request(app).post(`/api/v1${path}`).set(auth).send(body),
    patch: (path: string, body: object) =>
      request(app).patch(`/api/v1${path}`).set(auth).send(body),
    put: (path: string, body: object) => request(app).put(`/api/v1${path}`).set(auth).send(body),
    delete: (path: string) => request(app).delete(`/api/v1${path}`).set(auth),
  };
}

export async function newBuilding(token: string, overrides: object = {}): Promise<string> {
  const res = await api(token).post('/buildings', { ...VALID_BUILDING, ...overrides });
  expect(res.status).toBe(201);
  return res.body.building.id;
}

export async function newFloor(token: string, buildingId: string, body: object): Promise<string> {
  const res = await api(token).post(`/buildings/${buildingId}/floors`, body);
  expect(res.status).toBe(201);
  return res.body.floor.id;
}

// Archives directly in the database (the archive endpoints come in piece 10).
export async function archiveBuilding(id: string): Promise<void> {
  await prisma.building.update({ where: { id }, data: { archivedAt: new Date() } });
}
export async function archiveFloor(id: string): Promise<void> {
  await prisma.floor.update({ where: { id }, data: { archivedAt: new Date() } });
}
export async function archiveFlat(id: string): Promise<void> {
  await prisma.flat.update({ where: { id }, data: { archivedAt: new Date() } });
}

export async function newFlat(token: string, floorId: string, body: object): Promise<string> {
  const res = await api(token).post(`/floors/${floorId}/flats`, body);
  expect(res.status).toBe(201);
  return res.body.flat.id;
}

// Leases inserted directly, for statuses the API can't produce yet (activate and end come
// in Phase 4). The fields follow what those transitions will set, so a fixture never looks
// like a lease the app could not have: NOTICE and ENDED have a moveOutDate (default: the
// endDate), ACTIVE does not; activatedAt is set once a lease has been ACTIVE; an ENDED one
// has endedAt and endReason. Lease_money needs rent > 0; Lease_dates needs end >= start
// and moveOutDate >= start. Dates are "YYYY-MM-DD".
export interface LeaseFixture {
  startDate?: string;
  endDate?: string;
  moveOutDate?: string | null;
  noticePeriodDays?: number;
  monthlyRentPaise?: number;
  depositPaise?: number; // the agreed deposit (the Deposit row comes with its invoice)
  previousLeaseId?: string; // makes the lease a renewal of that one
}

export function leaseFixtureData(status: LeaseStatus, fixture: LeaseFixture = {}) {
  const startDate = fixture.startDate ?? '2026-01-01';
  const endDate = fixture.endDate ?? '2026-11-30';
  const hasMoveOut = status === 'NOTICE' || status === 'ENDED';
  const moveOutDate =
    fixture.moveOutDate !== undefined ? fixture.moveOutDate : hasMoveOut ? endDate : null;
  const wasActive = status === 'ACTIVE' || status === 'NOTICE' || status === 'ENDED';
  return {
    status,
    startDate: fromDateOnly(startDate),
    endDate: fromDateOnly(endDate),
    moveOutDate: moveOutDate === null ? null : fromDateOnly(moveOutDate),
    monthlyRentPaise: fixture.monthlyRentPaise ?? 1_500_000,
    depositPaise: fixture.depositPaise ?? 0,
    noticePeriodDays: fixture.noticePeriodDays ?? 30,
    activatedAt: wasActive ? fromDateOnly(startDate) : null,
    endedAt: status === 'ENDED' && moveOutDate !== null ? fromDateOnly(moveOutDate) : null,
    endReason: status === 'ENDED' ? ('MOVED_OUT' as const) : null,
    cancelledAt: status === 'CANCELLED' ? fromDateOnly(startDate) : null,
    previousLeaseId: fixture.previousLeaseId ?? null,
  };
}

// A lease with no roster (property tests only care about the flat's leases).
export async function addLease(
  flatId: string,
  status: LeaseStatus,
  fixture: LeaseFixture = {},
): Promise<void> {
  await prisma.lease.create({ data: { flatId, ...leaseFixtureData(status, fixture) } });
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
