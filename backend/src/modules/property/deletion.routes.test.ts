import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  addLease,
  api,
  newBuilding,
  newFlat,
  newFloor,
  ownerToken,
  wait,
} from '../../test/propertyHelpers.js';
import { lockFlatsOfBuildingForUpdate, lockFlatsOfFloorForUpdate } from './property.locks.js';

// Piece 10b: hard delete against the real app and test Postgres.

// The real locks wrapped in vi.fn, so the race tests can pause a building or floor delete
// after it has taken all its locks (the flats lock is the last one).
vi.mock('./property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./property.locks.js')>();
  return {
    ...actual,
    lockFlatsOfBuildingForUpdate: vi.fn(actual.lockFlatsOfBuildingForUpdate),
    lockFlatsOfFloorForUpdate: vi.fn(actual.lockFlatsOfFloorForUpdate),
  };
});
const buildingFlatsLockSpy = vi.mocked(lockFlatsOfBuildingForUpdate);
const floorFlatsLockSpy = vi.mocked(lockFlatsOfFloorForUpdate);

beforeEach(() => {
  buildingFlatsLockSpy.mockClear();
  floorFlatsLockSpy.mockClear();
});

// An Owner and building "Sunrise Apartments": floor 1 with flats 101 and 102, floor 2 with 201.
async function setup() {
  const token = await ownerToken();
  const buildingId = await newBuilding(token);
  const floor1 = await newFloor(token, buildingId, { number: 1 });
  const floor2 = await newFloor(token, buildingId, { number: 2 });
  const flat101 = await newFlat(token, floor1, { number: '101' });
  const flat102 = await newFlat(token, floor1, { number: '102' });
  const flat201 = await newFlat(token, floor2, { number: '201' });
  return { token, buildingId, floor1, floor2, flat101, flat102, flat201 };
}

async function counts() {
  return {
    buildings: await prisma.building.count(),
    floors: await prisma.floor.count(),
    flats: await prisma.flat.count(),
  };
}

describe('delete a flat', () => {
  it('deletes a flat with no history and audits a snapshot of it', async () => {
    const { token, floor1, flat101 } = await setup();
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });

    const res = await api(token).delete(`/flats/${flat101}`);
    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect((await api(token).get(`/flats/${flat101}`)).status).toBe(404);

    const rows = await prisma.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'OWNER',
      actorUserId: owner.id,
      action: 'ENTITY_DELETED',
      entityType: 'FLAT',
      entityId: flat101,
      after: null,
    });
    expect(rows[0]?.before).toMatchObject({
      id: flat101,
      number: '101',
      floorId: floor1,
      archivedAt: null,
      createdAt: expect.any(String),
    });
    expect(['127.0.0.1', '::1']).toContain(rows[0]?.ip);
  });

  it('refuses a flat with any lease, even a cancelled one', async () => {
    const { token, flat101 } = await setup();
    await addLease(flat101, 'CANCELLED');

    const res = await api(token).delete(`/flats/${flat101}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DELETE_BLOCKED',
      message: "Can't delete this flat: it has history (leases). Archive it instead.",
    });
    expect(await prisma.flat.count({ where: { id: flat101 } })).toBe(1);
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('deletes an archived flat, which frees its number', async () => {
    const { token, floor1, flat101 } = await setup();
    expect((await api(token).post(`/flats/${flat101}/archive`, {})).status).toBe(200);

    expect((await api(token).delete(`/flats/${flat101}`)).status).toBe(204);
    expect((await api(token).post(`/floors/${floor1}/flats`, { number: '101' })).status).toBe(201);
  });
});

describe('delete a floor or building (cascade through empty children)', () => {
  it('deletes a floor with its flats, auditing each', async () => {
    const { token, floor1, floor2, flat101, flat102, flat201 } = await setup();

    expect((await api(token).delete(`/floors/${floor1}`)).status).toBe(204);
    expect(await counts()).toEqual({ buildings: 1, floors: 1, flats: 1 });
    expect(await prisma.flat.count({ where: { id: flat201, floorId: floor2 } })).toBe(1);

    const rows = await prisma.auditLog.findMany();
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.entityType === 'FLOOR')).toMatchObject({
      entityId: floor1,
      before: { id: floor1, number: 1 },
      after: { cascade: { flats: 2 } },
    });
    const flatRows = rows.filter((row) => row.entityType === 'FLAT');
    expect(flatRows.map((row) => row.entityId).sort()).toEqual([flat101, flat102].sort());
    for (const row of flatRows) {
      expect(row.after).toEqual({ cascadeFrom: { entityType: 'FLOOR', entityId: floor1 } });
    }
  });

  it('refuses a floor when one of its flats has history, deleting nothing', async () => {
    const { token, floor1, flat102 } = await setup();
    await addLease(flat102, 'ENDED');

    const res = await api(token).delete(`/floors/${floor1}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DELETE_BLOCKED',
      message: "Can't delete this floor: it has history (leases). Archive it instead.",
    });
    // Flat 101 had no history, but the transaction rolled back as a whole.
    expect(await counts()).toEqual({ buildings: 1, floors: 2, flats: 3 });
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('deletes a building with its floors and flats, leaving other buildings alone', async () => {
    const { token, buildingId } = await setup();
    const other = await newBuilding(token, { name: 'Moonlight Residency' });
    await newFlat(token, await newFloor(token, other, { number: 1 }), { number: '101' });

    expect((await api(token).delete(`/buildings/${buildingId}`)).status).toBe(204);
    expect(await counts()).toEqual({ buildings: 1, floors: 1, flats: 1 });
    expect((await api(token).get(`/buildings/${buildingId}`)).status).toBe(404);

    const rows = await prisma.auditLog.findMany();
    expect(rows).toHaveLength(6); // building, 2 floors, 3 flats
    expect(rows.find((row) => row.entityType === 'BUILDING')).toMatchObject({
      entityId: buildingId,
      before: { id: buildingId, name: 'Sunrise Apartments', pincode: '560001' },
      after: { cascade: { floors: 2, flats: 3 } },
    });
    for (const row of rows.filter((r) => r.entityType !== 'BUILDING')) {
      expect(row.after).toEqual({ cascadeFrom: { entityType: 'BUILDING', entityId: buildingId } });
    }
  });

  it('refuses a building that history refers to directly, deleting nothing', async () => {
    const { token, buildingId } = await setup();
    // Inserted directly; announcements come in a later phase.
    await prisma.announcement.create({ data: { buildingId, title: 'Water cut', body: 'Sunday' } });

    const res = await api(token).delete(`/buildings/${buildingId}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DELETE_BLOCKED',
      message: "Can't delete this building: it has history (announcements). Archive it instead.",
    });
    // The flats and floors were deleted first inside the transaction; the rollback restored them.
    expect(await counts()).toEqual({ buildings: 1, floors: 2, flats: 3 });
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('404s unknown and malformed ids on all three routes', async () => {
    const token = await ownerToken();
    for (const [base, what] of [
      ['/buildings', 'Building'],
      ['/floors', 'Floor'],
      ['/flats', 'Flat'],
    ]) {
      for (const id of [randomUUID(), 'not-a-uuid']) {
        const res = await api(token).delete(`${base}/${id}`);
        expect(res.status, `${base}/${id}`).toBe(404);
        expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: `${what} not found` });
      }
    }
  });
});

describe('races', () => {
  // Pauses the next call of `spy` (a flats lock, the last lock a delete takes) for 300 ms
  // after the real lock. Resolves once all the delete's locks are held.
  function pauseAfter(
    spy: typeof buildingFlatsLockSpy | typeof floorFlatsLockSpy,
    name: 'lockFlatsOfBuildingForUpdate' | 'lockFlatsOfFloorForUpdate',
  ): Promise<void> {
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => (reached = resolve));
    spy.mockImplementationOnce(async (...args) => {
      const real =
        await vi.importActual<typeof import('./property.locks.js')>('./property.locks.js');
      await real[name](...args);
      reached();
      await wait(300);
    });
    return locked;
  }

  // Sends `req` and reports whether it has finished yet.
  function track<T>(req: PromiseLike<T>) {
    let done = false;
    const promise = Promise.resolve(req).then((value) => {
      done = true;
      return value;
    });
    return { promise, isDone: () => done };
  }

  it('R4: a flat creation on a floor being deleted waits, then gets 404', async () => {
    const { token, floor1 } = await setup();
    const locked = pauseAfter(floorFlatsLockSpy, 'lockFlatsOfFloorForUpdate');
    const remove = track(api(token).delete(`/floors/${floor1}`));
    await locked;

    // createFlat reads the floor (no lock needed), then waits at the floor's FOR SHARE.
    const create = track(api(token).post(`/floors/${floor1}/flats`, { number: '103' }));
    await wait(200);
    expect(create.isDone()).toBe(false);

    expect((await remove.promise).status).toBe(204);
    const res = await create.promise;
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Floor not found' });
    expect(await prisma.flat.count({ where: { number: '103' } })).toBe(0);
  });

  it('R5: a flat creation in a building being deleted waits, then gets 404', async () => {
    const { token, buildingId, floor2 } = await setup();
    const locked = pauseAfter(buildingFlatsLockSpy, 'lockFlatsOfBuildingForUpdate');
    const remove = track(api(token).delete(`/buildings/${buildingId}`));
    await locked;

    // createFlat reads the floor, then waits at the building's FOR SHARE.
    const create = track(api(token).post(`/floors/${floor2}/flats`, { number: '202' }));
    await wait(200);
    expect(create.isDone()).toBe(false);

    expect((await remove.promise).status).toBe(204);
    const res = await create.promise;
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Floor not found' });
    expect(await counts()).toEqual({ buildings: 0, floors: 0, flats: 0 });
  });
});

describe('access', () => {
  it('needs an Owner token on all three routes', async () => {
    const tenant = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });

    for (const base of ['/buildings', '/floors', '/flats']) {
      const path = `${base}/${randomUUID()}`;
      const anonymous = await request(app).delete(`/api/v1${path}`);
      expect(anonymous.status, path).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

      const asTenant = await api(tenantToken).delete(path);
      expect(asTenant.status, path).toBe(403);
      expect(asTenant.body.error.code).toBe('FORBIDDEN');
    }
  });
});
