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
import { lockFlatsOfBuildingForUpdate } from './property.locks.js';

// Piece 10a: archive and unarchive (SPEC rule 6) against the real app and test Postgres.

// The real lock wrapped in vi.fn, so the race tests can pause a building archive or
// unarchive after it has taken all its locks (building, floors, then flats).
vi.mock('./property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./property.locks.js')>();
  return { ...actual, lockFlatsOfBuildingForUpdate: vi.fn(actual.lockFlatsOfBuildingForUpdate) };
});
const flatsLockSpy = vi.mocked(lockFlatsOfBuildingForUpdate);

beforeEach(() => {
  flatsLockSpy.mockClear();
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

// archivedAt as milliseconds (null if live), straight from the database.
async function buildingStamp(id: string): Promise<number | null> {
  const row = await prisma.building.findUniqueOrThrow({ where: { id } });
  return row.archivedAt?.getTime() ?? null;
}
async function floorStamp(id: string): Promise<number | null> {
  const row = await prisma.floor.findUniqueOrThrow({ where: { id } });
  return row.archivedAt?.getTime() ?? null;
}
async function flatStamp(id: string): Promise<number | null> {
  const row = await prisma.flat.findUniqueOrThrow({ where: { id } });
  return row.archivedAt?.getTime() ?? null;
}

describe('archive', () => {
  it('cascades a building with one stamp, keeping an earlier-archived flat its own', async () => {
    const { token, buildingId, floor1, floor2, flat101, flat102, flat201 } = await setup();
    expect((await api(token).post(`/flats/${flat102}/archive`, {})).status).toBe(200);
    const earlier = await flatStamp(flat102);
    await wait(5); // so the cascade's stamp differs from the earlier one

    const res = await api(token).post(`/buildings/${buildingId}/archive`, {});
    expect(res.status).toBe(200);
    expect(res.body.cascade).toEqual({ floors: 2, flats: 2 }); // 102 was already archived
    const at = await buildingStamp(buildingId);
    expect(at).not.toBeNull();
    expect(res.body.building.archivedAt).toBe(new Date(at!).toISOString());

    // Every child the cascade archived carries the building's stamp, to the millisecond.
    for (const stamp of [
      await floorStamp(floor1),
      await floorStamp(floor2),
      await flatStamp(flat101),
      await flatStamp(flat201),
    ]) {
      expect(stamp).toBe(at);
    }
    expect(await flatStamp(flat102)).toBe(earlier);
    expect(earlier).not.toBe(at);

    // Archived property is read-only (pieces 8 and 9).
    const create = await api(token).post(`/floors/${floor2}/flats`, { number: '202' });
    expect(create.status).toBe(409);
    expect(create.body.error.message).toBe('This building is archived. Unarchive it first.');
  });

  it('cascades a floor to its own flats only', async () => {
    const { token, buildingId, floor1, floor2, flat101, flat102, flat201 } = await setup();

    const res = await api(token).post(`/floors/${floor1}/archive`, {});
    expect(res.status).toBe(200);
    expect(res.body.floor).toMatchObject({ id: floor1, archivedAt: expect.any(String) });
    expect(res.body.cascade).toEqual({ flats: 2 });

    const at = await floorStamp(floor1);
    expect(await flatStamp(flat101)).toBe(at);
    expect(await flatStamp(flat102)).toBe(at);
    expect(await floorStamp(floor2)).toBeNull();
    expect(await flatStamp(flat201)).toBeNull();
    expect(await buildingStamp(buildingId)).toBeNull();
  });

  it('archives a single flat, which then leaves the list', async () => {
    const { token, floor1, flat101 } = await setup();

    const res = await api(token).post(`/flats/${flat101}/archive`, {});
    expect(res.status).toBe(200);
    expect(res.body.flat).toMatchObject({
      id: flat101,
      number: '101',
      archivedAt: expect.any(String),
      occupied: false,
      floor: { id: floor1, number: 1, label: null },
    });
    const list = await api(token).get('/flats');
    expect(list.body.items.map((item: { number: string }) => item.number)).toEqual(['102', '201']);
  });
});

describe('archive guard', () => {
  it('refuses a building with ACTIVE, NOTICE or DRAFT leases, but not ENDED or CANCELLED', async () => {
    const { token, buildingId, floor2, flat101, flat102, flat201 } = await setup();
    const flat202 = await newFlat(token, floor2, { number: '202' });
    await addLease(flat101, 'ACTIVE');
    await addLease(flat102, 'DRAFT');
    await addLease(flat201, 'NOTICE');
    await addLease(flat202, 'ENDED');
    await addLease(flat202, 'CANCELLED');

    const res = await api(token).post(`/buildings/${buildingId}/archive`, {});
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this building while flats in it have active, notice or draft leases: " +
        '101 (floor 1, ACTIVE), 102 (floor 1, DRAFT), 201 (floor 2, NOTICE). ' +
        'End or cancel those leases first.',
    });
    expect(await buildingStamp(buildingId)).toBeNull();
    expect(await prisma.flat.count({ where: { archivedAt: { not: null } } })).toBe(0);
    expect(await prisma.auditLog.count()).toBe(0);

    // Once those leases are over, the archive goes through.
    const ended = {
      status: 'ENDED',
      moveOutDate: new Date('2026-11-30T00:00:00.000Z'),
      endedAt: new Date(),
      endReason: 'MOVED_OUT',
    } as const;
    await prisma.lease.updateMany({ where: { status: { in: ['ACTIVE', 'NOTICE'] } }, data: ended });
    await prisma.lease.updateMany({ where: { status: 'DRAFT' }, data: { status: 'CANCELLED' } });
    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
  });

  it('checks only the flats under the floor or flat being archived', async () => {
    const { token, floor1, floor2, flat101, flat102 } = await setup();
    await addLease(flat101, 'DRAFT');
    await addLease(flat102, 'NOTICE');

    const floor = await api(token).post(`/floors/${floor1}/archive`, {});
    expect(floor.status).toBe(409);
    expect(floor.body.error.message).toBe(
      "Can't archive this floor while flats in it have active, notice or draft leases: " +
        '101 (floor 1, DRAFT), 102 (floor 1, NOTICE). End or cancel those leases first.',
    );

    const flat = await api(token).post(`/flats/${flat102}/archive`, {});
    expect(flat.status).toBe(409);
    expect(flat.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this flat while it has an active, notice or draft lease (NOTICE). End or cancel it first.",
    });

    // Floor 2 has no such lease; its sibling's leases don't matter.
    expect((await api(token).post(`/floors/${floor2}/archive`, {})).status).toBe(200);
  });

  it('names at most 10 blocking flats', async () => {
    const token = await ownerToken();
    const buildingId = await newBuilding(token);
    const floor = await newFloor(token, buildingId, { number: 3 });
    const numbers = Array.from({ length: 12 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);
    for (const number of numbers) {
      await addLease(await newFlat(token, floor, { number }), 'DRAFT');
    }

    const res = await api(token).post(`/buildings/${buildingId}/archive`, {});
    expect(res.status).toBe(409);
    const shown = numbers.slice(0, 10).map((number) => `${number} (floor 3, DRAFT)`);
    expect(res.body.error.message).toBe(
      "Can't archive this building while flats in it have active, notice or draft leases: " +
        `${shown.join(', ')}, and 2 more. End or cancel those leases first.`,
    );
  });
});

describe('unarchive', () => {
  it('restores exactly the children carrying the building stamp', async () => {
    const { token, buildingId, floor1, floor2, flat101, flat102, flat201 } = await setup();
    expect((await api(token).post(`/flats/${flat201}/archive`, {})).status).toBe(200);
    const earlier = await flatStamp(flat201);
    await wait(5);
    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
    const at = (await buildingStamp(buildingId))!;
    // A flat archived 1 ms away from the cascade: close is not equal, so it must stay archived.
    await prisma.flat.update({ where: { id: flat102 }, data: { archivedAt: new Date(at + 1) } });

    const res = await api(token).post(`/buildings/${buildingId}/unarchive`, {});
    expect(res.status).toBe(200);
    expect(res.body.building.archivedAt).toBeNull();
    expect(res.body.cascade).toEqual({ floors: 2, flats: 1 });

    expect(await floorStamp(floor1)).toBeNull();
    expect(await floorStamp(floor2)).toBeNull();
    expect(await flatStamp(flat101)).toBeNull();
    expect(await flatStamp(flat102)).toBe(at + 1);
    expect(await flatStamp(flat201)).toBe(earlier);
  });

  it('refuses a floor under an archived building, and restores only matching flats', async () => {
    const { token, buildingId, floor1, flat101, flat102 } = await setup();

    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
    const blocked = await api(token).post(`/floors/${floor1}/unarchive`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'This building is archived. Unarchive it first.',
    });
    expect(await floorStamp(floor1)).not.toBeNull();
    expect((await api(token).post(`/buildings/${buildingId}/unarchive`, {})).status).toBe(200);

    // Flat 102 archived on its own first, then the floor: only 101 comes back with it.
    expect((await api(token).post(`/flats/${flat102}/archive`, {})).status).toBe(200);
    await wait(5);
    expect((await api(token).post(`/floors/${floor1}/archive`, {})).status).toBe(200);
    const res = await api(token).post(`/floors/${floor1}/unarchive`, {});
    expect(res.status).toBe(200);
    expect(res.body.cascade).toEqual({ flats: 1 });
    expect(res.body.floor.archivedAt).toBeNull();
    expect(await flatStamp(flat101)).toBeNull();
    expect(await flatStamp(flat102)).not.toBeNull();
  });

  it('refuses a flat under an archived floor or building', async () => {
    const { token, buildingId, floor1, flat101, flat201 } = await setup();

    expect((await api(token).post(`/floors/${floor1}/archive`, {})).status).toBe(200);
    const floorArchived = await api(token).post(`/flats/${flat101}/unarchive`, {});
    expect(floorArchived.status).toBe(409);
    expect(floorArchived.body.error.message).toBe('This floor is archived. Unarchive it first.');

    // With the building archived too, the building is named (unarchive it first).
    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
    const buildingArchived = await api(token).post(`/flats/${flat101}/unarchive`, {});
    expect(buildingArchived.body.error.message).toBe(
      'This building is archived. Unarchive it first.',
    );
    expect(await flatStamp(flat101)).not.toBeNull();

    expect((await api(token).post(`/buildings/${buildingId}/unarchive`, {})).status).toBe(200);
    expect((await api(token).post(`/flats/${flat201}/archive`, {})).status).toBe(200);
    const res = await api(token).post(`/flats/${flat201}/unarchive`, {});
    expect(res.status).toBe(200);
    expect(res.body.flat).toMatchObject({ id: flat201, archivedAt: null });
  });
});

describe('already in that state', () => {
  it('refuses archiving an archived row and unarchiving a live one, without audit rows', async () => {
    const { token, buildingId, floor1, floor2, flat101, flat201 } = await setup();

    for (const [path, what] of [
      [`/buildings/${buildingId}`, 'building'],
      [`/floors/${floor2}`, 'floor'],
      [`/flats/${flat201}`, 'flat'],
    ]) {
      const res = await api(token).post(`${path}/unarchive`, {});
      expect(res.status, path).toBe(409);
      expect(res.body.error).toEqual({
        code: 'NOT_ARCHIVED',
        message: `This ${what} isn't archived.`,
      });
    }

    expect((await api(token).post(`/flats/${flat101}/archive`, {})).status).toBe(200);
    expect((await api(token).post(`/floors/${floor1}/archive`, {})).status).toBe(200);
    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
    const auditRows = await prisma.auditLog.count();

    for (const [path, what] of [
      [`/buildings/${buildingId}`, 'building'],
      [`/floors/${floor1}`, 'floor'],
      [`/flats/${flat101}`, 'flat'],
      [`/flats/${flat201}`, 'flat'], // archived by the building's cascade
    ]) {
      const res = await api(token).post(`${path}/archive`, {});
      expect(res.status, path).toBe(409);
      expect(res.body.error).toEqual({
        code: 'ARCHIVED',
        message: `This ${what} is already archived.`,
      });
    }
    expect(await prisma.auditLog.count()).toBe(auditRows);
  });

  it('404s unknown and malformed ids on all six routes', async () => {
    const token = await ownerToken();
    for (const [base, what] of [
      ['/buildings', 'Building'],
      ['/floors', 'Floor'],
      ['/flats', 'Flat'],
    ]) {
      for (const id of [randomUUID(), 'not-a-uuid']) {
        for (const action of ['archive', 'unarchive']) {
          const res = await api(token).post(`${base}/${id}/${action}`, {});
          expect(res.status, `${base}/${id}/${action}`).toBe(404);
          expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: `${what} not found` });
        }
      }
    }
  });
});

describe('audit', () => {
  it('writes one row per entity a building archive or unarchive changes', async () => {
    const { token, buildingId, floor1, floor2, flat101, flat102, flat201 } = await setup();
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });

    expect((await api(token).post(`/buildings/${buildingId}/archive`, {})).status).toBe(200);
    const at = new Date((await buildingStamp(buildingId))!).toISOString();
    const archived = await prisma.auditLog.findMany({ where: { action: 'ENTITY_ARCHIVED' } });
    expect(archived).toHaveLength(6); // building, 2 floors, 3 flats

    const parent = archived.find((row) => row.entityType === 'BUILDING');
    expect(parent).toMatchObject({
      actorType: 'OWNER',
      actorUserId: owner.id,
      entityId: buildingId,
      before: { archivedAt: null },
      after: { archivedAt: at, cascade: { floors: 2, flats: 3 } },
    });
    expect(['127.0.0.1', '::1']).toContain(parent?.ip);

    const cascadeFrom = { entityType: 'BUILDING', entityId: buildingId };
    const children = archived.filter((row) => row.entityType !== 'BUILDING');
    expect(children.map((row) => `${row.entityType}:${row.entityId}`).sort()).toEqual(
      [
        `FLAT:${flat101}`,
        `FLAT:${flat102}`,
        `FLAT:${flat201}`,
        `FLOOR:${floor1}`,
        `FLOOR:${floor2}`,
      ].sort(),
    );
    for (const row of children) {
      expect(row.before).toEqual({ archivedAt: null });
      expect(row.after).toEqual({ archivedAt: at, cascadeFrom });
      expect(row.actorUserId).toBe(owner.id);
    }

    expect((await api(token).post(`/buildings/${buildingId}/unarchive`, {})).status).toBe(200);
    const restored = await prisma.auditLog.findMany({ where: { action: 'ENTITY_UNARCHIVED' } });
    expect(restored).toHaveLength(6);
    expect(restored.find((row) => row.entityType === 'BUILDING')).toMatchObject({
      before: { archivedAt: at },
      after: { archivedAt: null, cascade: { floors: 2, flats: 3 } },
    });
    for (const row of restored.filter((r) => r.entityType !== 'BUILDING')) {
      expect(row.before).toEqual({ archivedAt: at });
      expect(row.after).toEqual({ archivedAt: null, cascadeFrom });
    }
  });

  it('writes rows for a floor cascade and a single row for a flat', async () => {
    const { token, floor1, flat101, flat102, flat201 } = await setup();

    expect((await api(token).post(`/floors/${floor1}/archive`, {})).status).toBe(200);
    const at = new Date((await floorStamp(floor1))!).toISOString();
    const floorRows = await prisma.auditLog.findMany();
    expect(floorRows.find((row) => row.entityType === 'FLOOR')).toMatchObject({
      entityId: floor1,
      action: 'ENTITY_ARCHIVED',
      after: { archivedAt: at, cascade: { flats: 2 } },
    });
    expect(
      floorRows
        .filter((row) => row.entityType === 'FLAT')
        .map((row) => row.entityId)
        .sort(),
    ).toEqual([flat101, flat102].sort());

    expect((await api(token).post(`/flats/${flat201}/archive`, {})).status).toBe(200);
    expect((await api(token).post(`/flats/${flat201}/unarchive`, {})).status).toBe(200);
    const flatRows = await prisma.auditLog.findMany({
      where: { entityId: flat201 },
      orderBy: { id: 'asc' },
    });
    expect(flatRows).toHaveLength(2);
    expect(flatRows[0]).toMatchObject({
      action: 'ENTITY_ARCHIVED',
      entityType: 'FLAT',
      entityId: flat201,
      before: { archivedAt: null },
    });
    expect(flatRows[0]?.after).toEqual({ archivedAt: expect.any(String) }); // no cascade key
    expect(flatRows[1]).toMatchObject({
      action: 'ENTITY_UNARCHIVED',
      entityId: flat201,
      after: { archivedAt: null },
    });
  });
});

describe('races', () => {
  // Pauses the next building archive or unarchive for 300 ms just after it has locked the
  // building, its floors and its flats. Resolves once those locks are held.
  function pauseAfterBuildingLocks(): Promise<void> {
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => (reached = resolve));
    flatsLockSpy.mockImplementationOnce(async (...args) => {
      const real =
        await vi.importActual<typeof import('./property.locks.js')>('./property.locks.js');
      await real.lockFlatsOfBuildingForUpdate(...args);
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

  it('R1: a flat creation waits for a building archive, then is refused', async () => {
    const { token, buildingId, floor2 } = await setup();
    const locked = pauseAfterBuildingLocks();
    const archive = track(api(token).post(`/buildings/${buildingId}/archive`, {}));
    await locked;

    const create = track(api(token).post(`/floors/${floor2}/flats`, { number: '301' }));
    await wait(200);
    expect(create.isDone()).toBe(false);

    expect((await archive.promise).status).toBe(200);
    const created = await create.promise;
    expect(created.status).toBe(409);
    expect(created.body.error.message).toBe('This building is archived. Unarchive it first.');
    expect(await prisma.flat.count({ where: { number: '301' } })).toBe(0);
  });

  it('R2: a second archive of the same building waits, then is refused', async () => {
    const { token, buildingId, floor1, flat201 } = await setup();
    const locked = pauseAfterBuildingLocks();
    const first = track(api(token).post(`/buildings/${buildingId}/archive`, {}));
    await locked;

    const second = track(api(token).post(`/buildings/${buildingId}/archive`, {}));
    await wait(200);
    expect(second.isDone()).toBe(false);

    expect((await first.promise).status).toBe(200);
    const res = await second.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This building is already archived.');
    // One cascade: one parent audit row, and the children carry the building's stamp.
    expect(await prisma.auditLog.count({ where: { entityType: 'BUILDING' } })).toBe(1);
    const at = await buildingStamp(buildingId);
    expect(await floorStamp(floor1)).toBe(at);
    expect(await flatStamp(flat201)).toBe(at);
  });

  it('R3: a floor unarchive waits for a building archive, then is refused', async () => {
    const { token, buildingId, floor2 } = await setup();
    expect((await api(token).post(`/floors/${floor2}/archive`, {})).status).toBe(200);
    const floorStampBefore = await floorStamp(floor2);
    const locked = pauseAfterBuildingLocks();
    const archive = track(api(token).post(`/buildings/${buildingId}/archive`, {}));
    await locked;

    const unarchive = track(api(token).post(`/floors/${floor2}/unarchive`, {}));
    await wait(200);
    expect(unarchive.isDone()).toBe(false);

    expect((await archive.promise).status).toBe(200);
    const res = await unarchive.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This building is archived. Unarchive it first.');
    // No live floor under an archived building.
    expect(await floorStamp(floor2)).toBe(floorStampBefore);
  });
});

describe('access', () => {
  const routes = (id: string) =>
    ['buildings', 'floors', 'flats'].flatMap((base) => [
      `/${base}/${id}/archive`,
      `/${base}/${id}/unarchive`,
    ]);

  it('needs a token on all six routes', async () => {
    for (const path of routes(randomUUID())) {
      const res = await request(app).post(`/api/v1${path}`).send({});
      expect(res.status, path).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('refuses a tenant on all six routes', async () => {
    const tenant = await createUser({ role: 'TENANT' });
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    for (const path of routes(randomUUID())) {
      const res = await api(token).post(path, {});
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });
});
