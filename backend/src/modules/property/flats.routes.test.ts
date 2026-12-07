import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  api,
  archiveBuilding,
  archiveFloor,
  newBuilding,
  newFloor,
  ownerToken,
  wait,
} from '../../test/propertyHelpers.js';
import { lockFloorForShare } from './property.locks.js';

// Piece 9: flats against the real app and test Postgres.

// Both real locks wrapped in vi.fn, so the race tests can pause a flat creation just
// after it has share-locked the building and then the floor.
vi.mock('./property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./property.locks.js')>();
  return {
    ...actual,
    lockBuildingForShare: vi.fn(actual.lockBuildingForShare),
    lockFloorForShare: vi.fn(actual.lockFloorForShare),
  };
});
const floorLockSpy = vi.mocked(lockFloorForShare);

beforeEach(() => {
  floorLockSpy.mockClear();
});

const INT32_MAX = 2_147_483_647;

async function newFlat(token: string, floorId: string, body: object): Promise<string> {
  const res = await api(token).post(`/floors/${floorId}/flats`, body);
  expect(res.status).toBe(201);
  return res.body.flat.id;
}

async function archiveFlat(id: string): Promise<void> {
  await prisma.flat.update({ where: { id }, data: { archivedAt: new Date() } });
}

// Leases are inserted directly (the lease endpoints come in Phase 3). Only these fields
// are required; Lease_money needs rent > 0 and Lease_dates needs end >= start.
async function addLease(flatId: string, status: LeaseStatus): Promise<void> {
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

// An Owner, a building "Sunrise Apartments" and two floors (1 and 2).
async function setup() {
  const token = await ownerToken();
  const buildingId = await newBuilding(token);
  const floor1 = await newFloor(token, buildingId, { number: 1 });
  const floor2 = await newFloor(token, buildingId, { number: 2 });
  return { token, buildingId, floor1, floor2 };
}

// The flat numbers in a list response, in order.
function numbers(body: { items: { number: string }[] }): string[] {
  return body.items.map((item) => item.number);
}

describe('create', () => {
  it('creates a flat, normalising the number, with summaries and no warnings', async () => {
    const { token, buildingId, floor1 } = await setup();

    const res = await api(token).post(`/floors/${floor1}/flats`, {
      number: ' a-101 ',
      bedrooms: 2,
      areaSqft: 950,
      defaultRentPaise: 1_500_000,
      defaultDepositPaise: 3_000_000,
      notes: ' Corner flat ',
    });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      flat: {
        id: expect.any(String),
        floorId: floor1,
        number: 'A-101',
        bedrooms: 2,
        areaSqft: 950,
        defaultRentPaise: 1_500_000,
        defaultDepositPaise: 3_000_000,
        notes: 'Corner flat',
        archivedAt: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        occupied: false,
        floor: { id: floor1, number: 1, label: null },
        building: { id: buildingId, name: 'Sunrise Apartments' },
      },
      // The flat must not warn about itself (the warning query excludes its own floor).
      warnings: [],
    });
    const row = await prisma.flat.findUniqueOrThrow({ where: { id: res.body.flat.id } });
    expect(row.number).toBe('A-101');
  });

  it('rejects bad numbers, sizes and money; accepts the boundaries', async () => {
    const { token, floor1 } = await setup();

    for (const body of [
      {}, // number missing
      { number: '' },
      { number: '   ' },
      { number: 'A 2' }, // space
      { number: 'A--2' }, // double separator
      { number: '-1' }, // leading separator
      { number: 'A-' }, // trailing separator
      { number: '#1' },
      { number: 'A'.repeat(21) },
      { number: '1', bedrooms: -1 },
      { number: '1', bedrooms: 21 },
      { number: '1', bedrooms: 1.5 },
      { number: '1', areaSqft: 0 },
      { number: '1', defaultRentPaise: 0 }, // rent must be positive
      { number: '1', defaultRentPaise: -1 },
      { number: '1', defaultRentPaise: 1500.5 }, // paise are integers
      { number: '1', defaultRentPaise: '150000' }, // a string, not a number
      { number: '1', defaultRentPaise: INT32_MAX + 1 }, // Postgres would 500 on this
      { number: '1', defaultDepositPaise: -1 },
    ]) {
      const res = await api(token).post(`/floors/${floor1}/flats`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
    }
    expect(await prisma.flat.count()).toBe(0);

    const res = await api(token).post(`/floors/${floor1}/flats`, {
      number: 'B/12',
      bedrooms: 0,
      defaultRentPaise: INT32_MAX,
      defaultDepositPaise: 0,
    });
    expect(res.status).toBe(201);
    expect(res.body.flat).toMatchObject({
      number: 'B/12',
      bedrooms: 0,
      defaultRentPaise: INT32_MAX,
      defaultDepositPaise: 0,
    });
  });

  it('refuses a duplicate number on the same floor, whatever the case, even if archived', async () => {
    const { token, floor1 } = await setup();
    const first = await newFlat(token, floor1, { number: 'A-101' });

    const sameCase = await api(token).post(`/floors/${floor1}/flats`, { number: 'a-101' });
    expect(sameCase.status).toBe(409);
    expect(sameCase.body.error).toEqual({
      code: 'FLAT_NUMBER_TAKEN',
      message: 'Flat A-101 already exists on this floor (it may be archived). Unarchive it or use another number.',
    });

    await archiveFlat(first);
    const archived = await api(token).post(`/floors/${floor1}/flats`, { number: 'A-101' });
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe('FLAT_NUMBER_TAKEN');
    expect(await prisma.flat.count()).toBe(1);
  });

  it('refuses an archived floor or building, and 404s an unknown or malformed floor', async () => {
    const { token, buildingId, floor1, floor2 } = await setup();

    // An archived floor in a live building.
    await archiveFloor(floor1);
    const floorArchived = await api(token).post(`/floors/${floor1}/flats`, { number: '101' });
    expect(floorArchived.status).toBe(409);
    expect(floorArchived.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'This floor is archived. Unarchive it first.',
    });

    // An archived building: its message wins, even over an archived floor (unarchive the
    // building first).
    await archiveBuilding(buildingId);
    for (const floor of [floor1, floor2]) {
      const res = await api(token).post(`/floors/${floor}/flats`, { number: '101' });
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'ARCHIVED',
        message: 'This building is archived. Unarchive it first.',
      });
    }

    for (const floor of [randomUUID(), 'not-a-uuid']) {
      const res = await api(token).post(`/floors/${floor}/flats`, { number: '101' });
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Floor not found' });
    }
    expect(await prisma.flat.count()).toBe(0);
  });

  it('warns about the same number on other floors of the building, including archived flats', async () => {
    const { token, buildingId, floor1, floor2 } = await setup();
    await newFlat(token, floor1, { number: '101' });

    const second = await api(token).post(`/floors/${floor2}/flats`, { number: '101' });
    expect(second.status).toBe(201);
    expect(second.body.warnings).toEqual([
      { code: 'FLAT_NUMBER_IN_BUILDING', message: 'Flat 101 also exists on floor 1 of this building.' },
    ]);

    // An archived "101" on the ground floor still counts: unarchiving it brings the clash back.
    const ground = await newFloor(token, buildingId, { number: 0 });
    await archiveFlat(await newFlat(token, ground, { number: '101' }));
    const floor3 = await newFloor(token, buildingId, { number: 3 });
    const third = await api(token).post(`/floors/${floor3}/flats`, { number: '101' });
    expect(third.body.warnings).toEqual([
      {
        code: 'FLAT_NUMBER_IN_BUILDING',
        message: 'Flat 101 also exists on floors 0 (archived), 1 and 2 of this building.',
      },
    ]);

    // The same number in another building is unrelated.
    const other = await newBuilding(token, { name: 'Moonlight Residency' });
    const otherFloor = await newFloor(token, other, { number: 1 });
    const unrelated = await api(token).post(`/floors/${otherFloor}/flats`, { number: '101' });
    expect(unrelated.status).toBe(201);
    expect(unrelated.body.warnings).toEqual([]);
  });
});

describe('update', () => {
  it('changes fields, clears them with null, and rejects bad bodies', async () => {
    const { token, floor1 } = await setup();
    const id = await newFlat(token, floor1, {
      number: '101',
      bedrooms: 2,
      areaSqft: 950,
      defaultRentPaise: 1_500_000,
      defaultDepositPaise: 3_000_000,
      notes: 'Corner flat',
    });

    const changed = await api(token).patch(`/flats/${id}`, { number: ' b-2 ', bedrooms: 3 });
    expect(changed.status).toBe(200);
    expect(changed.body.flat).toMatchObject({
      number: 'B-2',
      bedrooms: 3,
      areaSqft: 950, // absent = left alone
      defaultRentPaise: 1_500_000,
    });
    expect(changed.body.warnings).toEqual([]);

    const cleared = await api(token).patch(`/flats/${id}`, {
      bedrooms: null,
      areaSqft: null,
      defaultRentPaise: null,
      defaultDepositPaise: null,
      notes: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.flat).toMatchObject({
      number: 'B-2',
      bedrooms: null,
      areaSqft: null,
      defaultRentPaise: null,
      defaultDepositPaise: null,
      notes: null,
    });

    for (const body of [
      {},
      { floorId: randomUUID() }, // a flat can't move floors
      { archivedAt: new Date().toISOString() },
      { nmber: '102' }, // typo
      { number: null }, // the number can't be cleared
      { defaultRentPaise: 0 },
    ]) {
      const res = await api(token).patch(`/flats/${id}`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    for (const flat of [randomUUID(), 'not-a-uuid']) {
      const res = await api(token).patch(`/flats/${flat}`, { bedrooms: 1 });
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Flat not found' });
    }
  });

  it('refuses a taken number and an archived flat; warns only when the number changes', async () => {
    const { token, floor1, floor2 } = await setup();
    await newFlat(token, floor1, { number: '101' });
    const flat102 = await newFlat(token, floor1, { number: '102', notes: 'Original' });
    const flat201 = await newFlat(token, floor2, { number: '201' });

    const taken = await api(token).patch(`/flats/${flat102}`, { number: '101' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('FLAT_NUMBER_TAKEN');

    // Renumbering into a clash with another floor: allowed, with a warning.
    const renumbered = await api(token).patch(`/flats/${flat201}`, { number: '101' });
    expect(renumbered.status).toBe(200);
    expect(renumbered.body.warnings).toEqual([
      { code: 'FLAT_NUMBER_IN_BUILDING', message: 'Flat 101 also exists on floor 1 of this building.' },
    ]);

    // Changing only the rent doesn't repeat the old warning.
    const rentOnly = await api(token).patch(`/flats/${flat201}`, { defaultRentPaise: 1_200_000 });
    expect(rentOnly.status).toBe(200);
    expect(rentOnly.body.warnings).toEqual([]);

    await archiveFlat(flat102);
    const archived = await api(token).patch(`/flats/${flat102}`, { notes: 'Changed' });
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'This flat is archived. Unarchive it first.',
    });
    const row = await prisma.flat.findUniqueOrThrow({ where: { id: flat102 } });
    expect(row.notes).toBe('Original');
  });
});

describe('list', () => {
  it('pages oldest first with a cursor', async () => {
    const { token, floor1 } = await setup();
    for (const number of ['101', '102', '103']) {
      await newFlat(token, floor1, { number });
    }

    const first = await api(token).get('/flats?limit=2');
    expect(first.status).toBe(200);
    expect(numbers(first.body)).toEqual(['101', '102']);
    expect(first.body.nextCursor).toBe(first.body.items[1].id);

    const second = await api(token).get(`/flats?limit=2&cursor=${first.body.nextCursor}`);
    expect(numbers(second.body)).toEqual(['103']);
    expect(second.body.nextCursor).toBeNull();
  });

  it('filters by building and floor; mismatched or unknown ids match nothing', async () => {
    const { token, buildingId, floor1, floor2 } = await setup();
    await newFlat(token, floor1, { number: '101' });
    await newFlat(token, floor1, { number: '102' });
    await newFlat(token, floor2, { number: '201' });
    const other = await newBuilding(token, { name: 'Moonlight Residency' });
    const otherFloor = await newFloor(token, other, { number: 1 });
    await newFlat(token, otherFloor, { number: '101' });

    const cases: [string, string[]][] = [
      [`buildingId=${buildingId}`, ['101', '102', '201']],
      [`floorId=${floor2}`, ['201']],
      [`buildingId=${buildingId}&floorId=${floor2}`, ['201']], // both apply
      [`buildingId=${other}&floorId=${floor2}`, []], // mismatched
      [`buildingId=${randomUUID()}`, []],
      [`floorId=${randomUUID()}`, []],
    ];
    for (const [query, expected] of cases) {
      const res = await api(token).get(`/flats?${query}`);
      expect(res.status, query).toBe(200);
      expect(numbers(res.body), query).toEqual(expected);
    }

    for (const query of ['buildingId=nope', 'floorId=123']) {
      expect((await api(token).get(`/flats?${query}`)).status, query).toBe(400);
    }
  });

  it('hides archived flats unless ?archived=true', async () => {
    const { token, floor1 } = await setup();
    await newFlat(token, floor1, { number: '101' });
    await archiveFlat(await newFlat(token, floor1, { number: '102' }));

    expect(numbers((await api(token).get('/flats')).body)).toEqual(['101']);
    expect(numbers((await api(token).get('/flats?archived=true')).body)).toEqual(['101', '102']);
    expect((await api(token).get('/flats?archived=yes')).status).toBe(400);
  });

  it('derives occupancy from live (ACTIVE or NOTICE) leases', async () => {
    const { token, floor1 } = await setup();
    const statuses: [string, LeaseStatus[]][] = [
      ['ACT', ['ACTIVE']],
      ['NOT', ['NOTICE']],
      ['DRA', ['DRAFT']],
      ['END', ['ENDED']],
      ['CAN', ['CANCELLED']],
      ['NONE', []],
      ['MIX', ['ENDED', 'ACTIVE']], // a past tenant, and a current one
    ];
    for (const [number, leases] of statuses) {
      const id = await newFlat(token, floor1, { number });
      for (const status of leases) {
        await addLease(id, status);
      }
    }

    const all = await api(token).get('/flats');
    const occupied = Object.fromEntries(
      all.body.items.map((item: { number: string; occupied: boolean }) => [item.number, item.occupied]),
    );
    expect(occupied).toEqual({
      ACT: true,
      NOT: true,
      DRA: false,
      END: false,
      CAN: false,
      NONE: false,
      MIX: true,
    });

    const occupiedOnly = await api(token).get('/flats?occupancy=occupied');
    expect(numbers(occupiedOnly.body)).toEqual(['ACT', 'NOT', 'MIX']);
    const vacantOnly = await api(token).get('/flats?occupancy=vacant');
    expect(numbers(vacantOnly.body)).toEqual(['DRA', 'END', 'CAN', 'NONE']);
    expect((await api(token).get('/flats?occupancy=full')).status).toBe(400);
  });

  it('combines building, occupancy and paging without repeats', async () => {
    const { token, buildingId, floor1, floor2 } = await setup();
    await newFlat(token, floor1, { number: 'V1' });
    await addLease(await newFlat(token, floor1, { number: 'O1' }), 'ACTIVE');
    await newFlat(token, floor1, { number: 'V2' });
    await newFlat(token, floor2, { number: 'V3' });
    await addLease(await newFlat(token, floor2, { number: 'O2' }), 'NOTICE');
    const other = await newBuilding(token, { name: 'Moonlight Residency' });
    await newFlat(token, await newFloor(token, other, { number: 1 }), { number: 'V4' });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `buildingId=${buildingId}&occupancy=vacant&limit=1${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await api(token).get(`/flats?${query}`);
      expect(res.status).toBe(200);
      seen.push(...numbers(res.body));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);

    expect(seen).toEqual(['V1', 'V2', 'V3']);
  });
});

describe('detail', () => {
  it('returns the flat with its floor, building and occupancy; 404 for unknown', async () => {
    const { token, buildingId, floor1 } = await setup();
    const id = await newFlat(token, floor1, { number: '101' });

    const vacant = await api(token).get(`/flats/${id}`);
    expect(vacant.status).toBe(200);
    expect(vacant.body).toEqual({
      flat: expect.objectContaining({ id, number: '101', occupied: false }),
      floor: { id: floor1, number: 1, label: null, archivedAt: null },
      building: { id: buildingId, name: 'Sunrise Apartments', archivedAt: null },
      occupied: false,
    });

    await addLease(id, 'ACTIVE');
    const occupied = await api(token).get(`/flats/${id}`);
    expect(occupied.body.occupied).toBe(true);
    expect(occupied.body.flat.occupied).toBe(true);

    // An archived flat is still readable.
    await archiveFlat(id);
    const archived = await api(token).get(`/flats/${id}`);
    expect(archived.status).toBe(200);
    expect(archived.body.flat.archivedAt).toEqual(expect.any(String));

    for (const flat of [randomUUID(), 'not-a-uuid']) {
      const res = await api(token).get(`/flats/${flat}`);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Flat not found' });
    }
  });
});

describe('races', () => {
  // Pauses the next flat creation for 300 ms just after it has share-locked the building
  // and then the floor. Resolves `locked` once both locks are held.
  function pauseAfterFloorLock(): Promise<void> {
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => (reached = resolve));
    floorLockSpy.mockImplementationOnce(async (...args) => {
      const real = await vi.importActual<typeof import('./property.locks.js')>('./property.locks.js');
      const result = await real.lockFloorForShare(...args);
      reached();
      await wait(300);
      return result;
    });
    return locked;
  }

  // Starts `archive` while a flat creation is paused holding its locks. Unblocked, the
  // UPDATE takes a few milliseconds; with the lock it must still be waiting at 200 ms.
  // Then both finish: the flat was created while its parents were live, and the archive
  // ran after it (piece 10's cascade would then archive the new flat too).
  async function expectArchiveToWait(token: string, floorId: string, archive: () => Promise<unknown>) {
    const locked = pauseAfterFloorLock();
    const create = api(token).post(`/floors/${floorId}/flats`, { number: '101' }).then((r) => r);
    await locked;

    let archiveDone = false;
    const archiving = archive().then(() => {
      archiveDone = true;
    });
    await wait(200);
    expect(archiveDone).toBe(false);

    expect((await create).status).toBe(201);
    await archiving;
    expect(archiveDone).toBe(true);
  }

  it('a floor archive waits for a flat being created on it', async () => {
    const { token, floor1 } = await setup();
    await expectArchiveToWait(token, floor1, () =>
      prisma.floor.update({ where: { id: floor1 }, data: { archivedAt: new Date() } }),
    );
  });

  it('a building archive waits for a flat being created in it', async () => {
    const { token, buildingId, floor1 } = await setup();
    await expectArchiveToWait(token, floor1, () =>
      prisma.building.update({ where: { id: buildingId }, data: { archivedAt: new Date() } }),
    );
  });
});

describe('access', () => {
  it('needs a token on /flats and /floors/:id/flats', async () => {
    for (const res of [
      await request(app).get('/api/v1/flats'),
      await request(app).get(`/api/v1/flats/${randomUUID()}`),
      await request(app).patch(`/api/v1/flats/${randomUUID()}`).send({ bedrooms: 1 }),
      await request(app).post(`/api/v1/floors/${randomUUID()}/flats`).send({ number: '101' }),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('refuses a tenant on /flats and /floors/:id/flats', async () => {
    const { floor1 } = await setup();
    const tenant = await createUser({ role: 'TENANT' });
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });

    for (const res of [
      await api(token).get('/flats'),
      await api(token).get(`/flats/${randomUUID()}`),
      await api(token).patch(`/flats/${randomUUID()}`, { bedrooms: 1 }),
      await api(token).post(`/floors/${floor1}/flats`, { number: '101' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(await prisma.flat.count()).toBe(0);
  });
});
