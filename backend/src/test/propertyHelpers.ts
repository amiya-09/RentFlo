import request from 'supertest';
import { expect } from 'vitest';
import type { LeaseStatus } from '../../generated/prisma/enums.js';
import { app } from '../app.js';
import { signAccessToken } from '../lib/jwt.js';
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

// Leases are inserted directly (the lease endpoints come in Phase 3). Only these fields
// are required; Lease_money needs rent > 0 and Lease_dates needs end >= start.
export async function addLease(flatId: string, status: LeaseStatus): Promise<void> {
  await prisma.lease.create({
    data: {
      flatId,
      status,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-11-30'),
      monthlyRentPaise: 1_500_000,
    },
  });
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
