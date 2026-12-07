import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { lockBuildingForShare } from './property.locks.js';

// Piece 8: buildings and floors against the real app and test Postgres.

// The real lock wrapped in vi.fn, so the race test can pause a floor creation just after
// it has share-locked the building.
vi.mock('./property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./property.locks.js')>();
  return { ...actual, lockBuildingForShare: vi.fn(actual.lockBuildingForShare) };
});
const lockSpy = vi.mocked(lockBuildingForShare);

beforeEach(() => {
  lockSpy.mockClear();
});

const VALID_BUILDING = {
  name: 'Sunrise Apartments',
  addressLine1: '12 MG Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  pincode: '560001',
};

async function ownerToken(): Promise<string> {
  const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

// Owner-authenticated requests.
function api(token: string) {
  const auth = { Authorization: `Bearer ${token}` };
  return {
    get: (path: string) => request(app).get(`/api/v1${path}`).set(auth),
    post: (path: string, body: object) => request(app).post(`/api/v1${path}`).set(auth).send(body),
    patch: (path: string, body: object) => request(app).patch(`/api/v1${path}`).set(auth).send(body),
  };
}

async function newBuilding(token: string, overrides: object = {}): Promise<string> {
  const res = await api(token).post('/buildings', { ...VALID_BUILDING, ...overrides });
  expect(res.status).toBe(201);
  return res.body.building.id;
}

async function newFloor(token: string, buildingId: string, body: object): Promise<string> {
  const res = await api(token).post(`/buildings/${buildingId}/floors`, body);
  expect(res.status).toBe(201);
  return res.body.floor.id;
}

// Archives directly in the database (the archive endpoints come in piece 10).
async function archiveBuilding(id: string): Promise<void> {
  await prisma.building.update({ where: { id }, data: { archivedAt: new Date() } });
}
async function archiveFloor(id: string): Promise<void> {
  await prisma.floor.update({ where: { id }, data: { archivedAt: new Date() } });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('buildings', () => {
  it('creates a building, trimming fields and normalising the PIN code', async () => {
    const token = await ownerToken();

    const res = await api(token).post('/buildings', {
      ...VALID_BUILDING,
      name: '  Sunrise Apartments  ',
      addressLine2: ' Near the park ',
      pincode: '560 001',
    });

    expect(res.status).toBe(201);
    expect(res.body.building).toEqual({
      id: expect.any(String),
      name: 'Sunrise Apartments',
      addressLine1: '12 MG Road',
      addressLine2: 'Near the park',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560001',
      archivedAt: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(await prisma.building.count()).toBe(1);
  });

  it('rejects missing fields, a bad PIN code and over-long values', async () => {
    const token = await ownerToken();
    const noName = Object.fromEntries(Object.entries(VALID_BUILDING).filter(([key]) => key !== 'name'));

    for (const body of [
      noName,
      { ...VALID_BUILDING, city: '   ' },
      { ...VALID_BUILDING, pincode: '56000' }, // 5 digits
      { ...VALID_BUILDING, pincode: '060001' }, // starts with 0
      { ...VALID_BUILDING, pincode: '56000A' },
      { ...VALID_BUILDING, name: 'x'.repeat(101) },
      { ...VALID_BUILDING, addressLine1: 'x'.repeat(201) },
    ]) {
      const res = await api(token).post('/buildings', body);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
    }
    expect(await prisma.building.count()).toBe(0);
  });

  it('lists live buildings by default, includes archived ones only with archived=true', async () => {
    const token = await ownerToken();
    const live = await newBuilding(token, { name: 'Live' });
    const archived = await newBuilding(token, { name: 'Old' });
    await archiveBuilding(archived);

    const ids = async (query: string) =>
      (await api(token).get(`/buildings${query}`)).body.items.map((b: { id: string }) => b.id);

    expect(await ids('')).toEqual([live]);
    expect(await ids('?archived=false')).toEqual([live]);
    expect(await ids('?archived=0')).toEqual([live]);
    expect(await ids('?archived=true')).toEqual([live, archived].sort());
    expect(await ids('?archived=1')).toEqual([live, archived].sort());
    // Only true/false/1/0: Zod's wider defaults (yes, on, any case) are switched off.
    for (const value of ['yes', 'TRUE', 'on', '']) {
      const res = await api(token).get(`/buildings?archived=${value}`);
      expect(res.status).toBe(400);
    }
  });

  it('pages through buildings with a cursor, oldest first, without overlap', async () => {
    const token = await ownerToken();
    const created = [
      await newBuilding(token, { name: 'A' }),
      await newBuilding(token, { name: 'B' }),
      await newBuilding(token, { name: 'C' }),
    ];
    const inIdOrder = [...created].sort();

    const first = await api(token).get('/buildings?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.items.map((b: { id: string }) => b.id)).toEqual(inIdOrder.slice(0, 2));
    expect(first.body.nextCursor).toBe(inIdOrder[1]);

    const second = await api(token).get(`/buildings?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.items.map((b: { id: string }) => b.id)).toEqual(inIdOrder.slice(2));
    expect(second.body.nextCursor).toBeNull();

    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=not-a-uuid']) {
      const res = await api(token).get(`/buildings?${query}`);
      expect(res.status).toBe(400);
    }
  });

  it('shows a building with its floors sorted by number', async () => {
    const token = await ownerToken();
    const id = await newBuilding(token);
    await newFloor(token, id, { number: 2 });
    await newFloor(token, id, { number: -1, label: 'Basement' });
    await newFloor(token, id, { number: 0, label: 'Ground' });
    const oldFloor = await newFloor(token, id, { number: 1 });
    await archiveFloor(oldFloor);

    const res = await api(token).get(`/buildings/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.building.id).toBe(id);
    expect(res.body.floors.map((f: { number: number }) => f.number)).toEqual([-1, 0, 2]);

    const all = await api(token).get(`/buildings/${id}?archived=true`);
    expect(all.body.floors.map((f: { number: number }) => f.number)).toEqual([-1, 0, 1, 2]);

    // Archived buildings stay readable; unknown and malformed ids are 404.
    await archiveBuilding(id);
    const archived = await api(token).get(`/buildings/${id}`);
    expect(archived.status).toBe(200);
    expect(archived.body.building.archivedAt).not.toBeNull();
    for (const missing of [randomUUID(), 'not-a-uuid']) {
      const res = await api(token).get(`/buildings/${missing}`);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ message: 'Building not found', code: 'NOT_FOUND' });
    }
  });

  it('updates only the fields sent; null clears addressLine2', async () => {
    const token = await ownerToken();
    const id = await newBuilding(token, { addressLine2: 'Near the park' });

    const res = await api(token).patch(`/buildings/${id}`, { city: ' Mysuru ', addressLine2: null });
    expect(res.status).toBe(200);
    expect(res.body.building).toMatchObject({
      name: VALID_BUILDING.name,
      city: 'Mysuru',
      addressLine2: null,
    });

    for (const body of [{}, { pinCode: '560002' }, { archivedAt: null }, { name: '' }]) {
      const bad = await api(token).patch(`/buildings/${id}`, body);
      expect(bad.status).toBe(400);
    }
    const unknown = await api(token).patch(`/buildings/${randomUUID()}`, { city: 'Pune' });
    expect(unknown.status).toBe(404);
  });

  it('refuses to edit an archived building', async () => {
    const token = await ownerToken();
    const id = await newBuilding(token);
    await archiveBuilding(id);

    const res = await api(token).patch(`/buildings/${id}`, { name: 'Renamed' });

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      message: 'This building is archived. Unarchive it first.',
      code: 'ARCHIVED',
    });
    expect((await prisma.building.findUniqueOrThrow({ where: { id } })).name).toBe(VALID_BUILDING.name);
  });
});

describe('floors', () => {
  it('creates floors; the same number in another building is fine', async () => {
    const token = await ownerToken();
    const a = await newBuilding(token, { name: 'A' });
    const b = await newBuilding(token, { name: 'B' });

    const res = await api(token).post(`/buildings/${a}/floors`, { number: 0, label: ' Ground ' });
    expect(res.status).toBe(201);
    expect(res.body.floor).toEqual({
      id: expect.any(String),
      buildingId: a,
      number: 0,
      label: 'Ground',
      archivedAt: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect((await api(token).post(`/buildings/${b}/floors`, { number: 0 })).status).toBe(201);
  });

  it('refuses a duplicate floor number, even against an archived floor', async () => {
    const token = await ownerToken();
    const id = await newBuilding(token);
    await newFloor(token, id, { number: 1 });
    const archived = await newFloor(token, id, { number: 2 });
    await archiveFloor(archived);

    for (const number of [1, 2]) {
      const res = await api(token).post(`/buildings/${id}/floors`, { number });
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({
        message: `Floor ${number} already exists in this building (it may be archived). Unarchive it or use another number.`,
        code: 'FLOOR_NUMBER_TAKEN',
      });
    }
    expect(await prisma.floor.count()).toBe(2);
  });

  it('refuses a floor in an archived or unknown building, or with a bad number', async () => {
    const token = await ownerToken();
    const archived = await newBuilding(token);
    await archiveBuilding(archived);

    const inArchived = await api(token).post(`/buildings/${archived}/floors`, { number: 0 });
    expect(inArchived.status).toBe(409);
    expect(inArchived.body.error.code).toBe('ARCHIVED');

    for (const missing of [randomUUID(), 'not-a-uuid']) {
      const res = await api(token).post(`/buildings/${missing}/floors`, { number: 0 });
      expect(res.status).toBe(404);
    }

    const live = await newBuilding(token);
    for (const number of [-6, 201, 1.5, '1']) {
      const res = await api(token).post(`/buildings/${live}/floors`, { number });
      expect(res.status).toBe(400);
    }
    expect(await prisma.floor.count()).toBe(0);
  });

  it('lists every floor of a building sorted by number, without pagination', async () => {
    const token = await ownerToken();
    const id = await newBuilding(token);
    for (const number of [3, -1, 0]) {
      await newFloor(token, id, { number });
    }
    const archived = await newFloor(token, id, { number: 1 });
    await archiveFloor(archived);

    const res = await api(token).get(`/buildings/${id}/floors?limit=1`); // limit is ignored
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: expect.any(Array) });
    expect(res.body.items.map((f: { number: number }) => f.number)).toEqual([-1, 0, 3]);

    const all = await api(token).get(`/buildings/${id}/floors?archived=true`);
    expect(all.body.items.map((f: { number: number }) => f.number)).toEqual([-1, 0, 1, 3]);
    expect((await api(token).get(`/buildings/${id}/floors?archived=yes`)).status).toBe(400);
    expect((await api(token).get(`/buildings/${randomUUID()}/floors`)).status).toBe(404);
  });

  it('updates a floor: label set and cleared, number changed', async () => {
    const token = await ownerToken();
    const building = await newBuilding(token);
    const id = await newFloor(token, building, { number: 1 });

    const labelled = await api(token).patch(`/floors/${id}`, { label: 'First' });
    expect(labelled.status).toBe(200);
    expect(labelled.body.floor).toMatchObject({ number: 1, label: 'First' });

    const moved = await api(token).patch(`/floors/${id}`, { number: 5, label: null });
    expect(moved.body.floor).toMatchObject({ number: 5, label: null });

    for (const body of [{}, { buildingId: randomUUID() }, { number: 201 }]) {
      expect((await api(token).patch(`/floors/${id}`, body)).status).toBe(400);
    }
    expect((await api(token).patch(`/floors/${randomUUID()}`, { label: 'X' })).status).toBe(404);
  });

  it('refuses to renumber onto a taken number, or to edit an archived floor', async () => {
    const token = await ownerToken();
    const building = await newBuilding(token);
    await newFloor(token, building, { number: 1 });
    const two = await newFloor(token, building, { number: 2 });

    const taken = await api(token).patch(`/floors/${two}`, { number: 1 });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('FLOOR_NUMBER_TAKEN');

    await archiveFloor(two);
    const archived = await api(token).patch(`/floors/${two}`, { label: 'Second' });
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual({
      message: 'This floor is archived. Unarchive it first.',
      code: 'ARCHIVED',
    });
    expect((await prisma.floor.findUniqueOrThrow({ where: { id: two } })).label).toBeNull();
  });

  it('holds the building lock while creating a floor, so an archive waits for it', async () => {
    const token = await ownerToken();
    const building = await newBuilding(token);

    // Pause the floor creation just after it share-locked the building.
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => (reached = resolve));
    lockSpy.mockImplementationOnce(async (...args) => {
      const real = await vi.importActual<typeof import('./property.locks.js')>('./property.locks.js');
      const result = await real.lockBuildingForShare(...args);
      reached();
      await wait(300);
      return result;
    });

    const create = api(token).post(`/buildings/${building}/floors`, { number: 0 }).then((r) => r);
    await locked;
    // Another connection archives the building while the floor transaction is paused.
    // Unblocked, this UPDATE takes a few milliseconds; with the lock it must still be
    // waiting near the end of the 300 ms pause.
    let archiveDone = false;
    const archive = prisma.building
      .update({ where: { id: building }, data: { archivedAt: new Date() } })
      .then(() => {
        archiveDone = true;
      });
    await wait(200);
    expect(archiveDone).toBe(false);

    // Both then complete: the floor was created while the building was live, and the
    // archive ran after it (piece 10's cascade would then archive the new floor too).
    expect((await create).status).toBe(201);
    await archive;
    expect(archiveDone).toBe(true);
  });
});

describe('access', () => {
  it('needs a token on both routers', async () => {
    for (const res of [
      await request(app).get('/api/v1/buildings'),
      await request(app).post('/api/v1/buildings').send(VALID_BUILDING),
      await request(app).patch(`/api/v1/floors/${randomUUID()}`).send({ label: 'X' }),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('refuses a tenant on both routers', async () => {
    const tenant = await createUser({ role: 'TENANT' });
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });

    for (const res of [
      await api(token).get('/buildings'),
      await api(token).post('/buildings', VALID_BUILDING),
      await api(token).patch(`/floors/${randomUUID()}`, { label: 'X' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(await prisma.building.count()).toBe(0);
  });
});
