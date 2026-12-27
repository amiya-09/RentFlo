import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { raiseAsOwner } from '../../test/maintenanceHelpers.js';
import { tokenOf } from '../../test/portalHelpers.js';
import {
  api,
  archiveBuilding,
  archiveFlat,
  newBuilding,
  newFlat,
  newFloor,
  ownerToken,
  wait,
} from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockBuildingForShare, lockBuildingForUpdate } from '../property/property.locks.js';

// What the Owner spends (SPEC rule 7).

vi.mock('../property/property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../property/property.locks.js')>();
  return {
    ...actual,
    lockBuildingForShare: vi.fn(actual.lockBuildingForShare),
    lockBuildingForUpdate: vi.fn(actual.lockBuildingForUpdate),
  };
});
const realLocks = await vi.importActual<typeof import('../property/property.locks.js')>(
  '../property/property.locks.js',
);

let token: string;
let owner: ReturnType<typeof api>;
let f101: string;
let f102: string;
let sunrise: string;
beforeEach(async () => {
  token = await ownerToken();
  owner = api(token);
  [f101, f102] = (await flatsOnOneFloor(token, 2)) as [string, string];
  sunrise = (await prisma.building.findFirstOrThrow()).id;
});
afterEach(() => {
  vi.useRealTimers();
});

const body = (extra: object = {}) => ({
  requestId: randomUUID(),
  category: 'REPAIRS',
  amountPaise: 250_000,
  incurredOn: '2026-12-01',
  description: 'New washer and labour',
  paymentMethod: 'UPI',
  ...extra,
});
async function add(extra: object = {}) {
  const res = await owner.post('/expenses', body(extra));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.expense;
}
const otherBuilding = () => newBuilding(token, { name: 'Moonlight' });
const audits = (action: 'EXPENSE_CREATED' | 'EXPENSE_UPDATED' | 'EXPENSE_VOIDED') =>
  prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });

describe('recording', () => {
  it('for the whole business, with an audit row', async () => {
    const expense = await add({ category: 'LEGAL', payee: 'Rao & Co' });
    expect(expense).toMatchObject({
      category: 'LEGAL',
      amountPaise: 250_000,
      incurredOn: '2026-12-01',
      payee: 'Rao & Co',
      building: null,
      flat: null,
      maintenanceRequest: null,
      voidedAt: null,
      allowedActions: ['EDIT', 'VOID'],
    });
    expect((await owner.get(`/expenses/${expense.id}`)).body.expense).toEqual(expense);
    expect(await audits('EXPENSE_CREATED')).toMatchObject([
      {
        actorType: 'OWNER',
        entityType: 'EXPENSE',
        entityId: expense.id,
        after: { amountPaise: 250_000, incurredOn: '2026-12-01', payee: 'Rao & Co' },
      },
    ]);
  });

  it('a flat brings its building, a request its flat and building', async () => {
    expect(await add({ flatId: f101 })).toMatchObject({
      building: { id: sunrise, name: 'Sunrise Apartments' },
      flat: { id: f101, number: '101' },
    });
    const request = await raiseAsOwner(token, { flatId: f102 });
    const expense = await add({ maintenanceRequestId: request.id });
    expect(expense).toMatchObject({
      building: { id: sunrise },
      flat: { id: f102 },
      maintenanceRequest: { id: request.id, number: request.number, title: 'Leaking tap' },
    });
    await add({ maintenanceRequestId: request.id, amountPaise: 100_000 });
    const wrong = await add({ maintenanceRequestId: request.id, amountPaise: 999 });
    await owner.post(`/expenses/${wrong.id}/void`, { reason: 'Typed twice' });
    const detail = (await owner.get(`/maintenance/${request.id}`)).body.request;
    expect(detail.expensesTotalPaise).toBe(350_000);
    expect(detail.expenses.map((e: { voided: boolean }) => e.voided)).toEqual([false, false, true]);
  });

  it('refuses places that do not fit together, at the field', async () => {
    const moonlight = await otherBuilding();
    const inFlat = await raiseAsOwner(token, { flatId: f101 });
    const cases: [object, string, number][] = [
      [{ flatId: f101, buildingId: moonlight }, 'flatId', 400],
      [{ maintenanceRequestId: inFlat.id, buildingId: moonlight }, 'maintenanceRequestId', 400],
      [{ maintenanceRequestId: inFlat.id, flatId: f102 }, 'maintenanceRequestId', 400],
      [{ buildingId: randomUUID() }, 'buildingId', 404],
      [{ flatId: randomUUID() }, 'flatId', 404],
      [{ maintenanceRequestId: randomUUID() }, 'maintenanceRequestId', 404],
    ];
    for (const [place, field, status] of cases) {
      const res = await owner.post('/expenses', body(place));
      expect(res.status).toBe(status);
      expect(res.body.error.details[0].path).toEqual([field]);
    }
    expect(await prisma.expense.count()).toBe(0);
  });

  it('for an archived flat or building too: it was still spent', async () => {
    await archiveFlat(f101);
    await archiveBuilding(sunrise);
    expect((await add({ flatId: f101 })).flat.id).toBe(f101);
    expect((await add({ buildingId: sunrise })).building.id).toBe(sunrise);
  });

  it("not for a future day, by the Owner's calendar", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z')); // 01:30 on the 10th in India
    owner = api(token);
    const res = await owner.post('/expenses', body({ incurredOn: '2026-12-11' }));
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      { path: ['incurredOn'], message: "The date can't be after today (2026-12-10)." },
    ]);
    await add({ incurredOn: '2026-12-10' });
  });

  it('refuses ₹0, part of a paisa, Razorpay, and unknown fields', async () => {
    for (const bad of [
      { amountPaise: 0 },
      { amountPaise: 10.5 },
      { amountPaise: '100' },
      { paymentMethod: 'RAZORPAY' },
      { category: 'PARTY' },
      { voidedAt: null },
      { requestId: undefined },
    ]) {
      expect((await owner.post('/expenses', body(bad))).status).toBe(400);
    }
  });
});

describe('the same form twice', () => {
  it('records one expense; the same id for another amount is refused', async () => {
    const first = body();
    const { id } = (await owner.post('/expenses', first)).body.expense;
    const again = await owner.post('/expenses', first);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, expense: { id } });
    const other = await owner.post('/expenses', { ...first, amountPaise: 1 });
    expect(other.status).toBe(400);
    expect(other.body.error.details[0].path).toEqual(['requestId']);
  });

  it('race: five at the same moment record one', async () => {
    const same = body({ flatId: f101 });
    // The first isn't in yet when the others look for it, so the unique index has to decide.
    const writing = pauseAfter(vi.mocked(lockBuildingForShare), realLocks.lockBuildingForShare);
    const first = track(owner.post('/expenses', same));
    await writing;
    const others = [1, 2, 3, 4].map(() => owner.post('/expenses', same));
    const answers = await Promise.all([first.promise, ...others]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(answers.map((res) => res.body.expense.id)).size).toBe(1);
    expect(await prisma.expense.count()).toBe(1);
    expect(await audits('EXPENSE_CREATED')).toHaveLength(1);
  });
});

describe('editing and voiding', () => {
  it('audits only what changed, and nothing when nothing did', async () => {
    const { id } = await add({ payee: 'Ravi' });
    const res = await owner.patch(`/expenses/${id}`, {
      amountPaise: 300_000,
      category: 'REPAIRS',
      payee: null,
    });
    expect(res.body.expense).toMatchObject({ amountPaise: 300_000, payee: null });
    await owner.patch(`/expenses/${id}`, { amountPaise: 300_000 });
    expect(await audits('EXPENSE_UPDATED')).toMatchObject([
      {
        entityId: id,
        before: { amountPaise: 250_000, payee: 'Ravi' },
        after: { amountPaise: 300_000, payee: null },
      },
    ]);
    const [row] = await audits('EXPENSE_UPDATED');
    expect(Object.keys(row!.after as object).sort()).toEqual(['amountPaise', 'payee']);
  });

  it('moves it to another place, by the same rules', async () => {
    const { id } = await add({ flatId: f101 });
    const moonlight = await otherBuilding();
    const floor = await newFloor(token, moonlight, { number: 1 });
    const far = await newFlat(token, floor, { number: '1' });
    const patch = (change: object) => owner.patch(`/expenses/${id}`, change);
    const half = await patch({ buildingId: moonlight });
    expect(half.status).toBe(400);
    expect(half.body.error.details[0].path).toEqual(['flatId']);
    const cleared = await patch({ buildingId: null });
    expect(cleared.status).toBe(400);
    expect(cleared.body.error.details[0].path).toEqual(['buildingId']);
    expect((await patch({ flatId: far })).body.expense).toMatchObject({
      building: { id: moonlight },
      flat: { id: far },
    });
    expect((await patch({ flatId: null, buildingId: null })).body.expense).toMatchObject({
      building: null,
      flat: null,
    });
    expect((await patch({ incurredOn: '2099-01-01' })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ requestId: randomUUID() })).status).toBe(400);
  });

  it('a voided one stays, with its reason, and never changes again', async () => {
    const { id } = await add();
    expect((await owner.post(`/expenses/${id}/void`, {})).status).toBe(400);
    const res = await owner.post(`/expenses/${id}/void`, { reason: 'Typed twice' });
    expect(res.body.expense).toMatchObject({ voidReason: 'Typed twice', allowedActions: [] });
    expect(res.body.expense.voidedAt).not.toBeNull();
    const edit = await owner.patch(`/expenses/${id}`, { amountPaise: 1 });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('INVALID_STATUS');
    expect(await audits('EXPENSE_VOIDED')).toMatchObject([
      { entityId: id, reason: 'Typed twice', before: { amountPaise: 250_000 } },
    ]);
    expect((await owner.patch(`/expenses/${randomUUID()}`, { amountPaise: 1 })).status).toBe(404);
  });

  it('race: five voids at once void it once', async () => {
    const { id } = await add();
    const answers = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => owner.post(`/expenses/${id}/void`, { reason: `Reason ${n}` })),
    );
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(await audits('EXPENSE_VOIDED')).toHaveLength(1);
  });

  it('race: an edit and a delete of its building both finish', async () => {
    const { id } = await add({ buildingId: sunrise });
    const locked = pauseAfter(vi.mocked(lockBuildingForUpdate), realLocks.lockBuildingForUpdate);
    const remove = track(owner.delete(`/buildings/${sunrise}`));
    await locked;
    const edit = track(owner.patch(`/expenses/${id}`, { flatId: f101 })); // waits for the building
    await wait(200);
    expect(edit.isDone()).toBe(false);
    const removed = await remove.promise;
    expect(removed.status).toBe(409);
    expect(removed.body.error.code).toBe('DELETE_BLOCKED');
    expect((await edit.promise).status).toBe(200);
  });
});

describe('the list', () => {
  it('filters by day, category and place, and leaves out voided ones', async () => {
    const november = await add({ incurredOn: '2026-11-30', category: 'INSURANCE' });
    const first = await add({ incurredOn: '2026-12-01', flatId: f101 });
    const last = await add({ incurredOn: '2026-12-05', buildingId: sunrise });
    const wrong = await add({ incurredOn: '2026-12-02' });
    await owner.post(`/expenses/${wrong.id}/void`, { reason: 'Typed twice' });
    const ids = async (query: string) =>
      (await owner.get(`/expenses${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await ids('')).toEqual([last.id, first.id, november.id]);
    expect(await ids('?includeVoided=true')).toEqual([wrong.id, last.id, first.id, november.id]);
    expect(await ids('?from=2026-12-01&to=2026-12-05')).toEqual([last.id, first.id]);
    expect(await ids('?to=2026-11-30')).toEqual([november.id]);
    expect(await ids('?category=INSURANCE')).toEqual([november.id]);
    expect(await ids(`?buildingId=${sunrise}`)).toEqual([last.id, first.id]);
    expect(await ids(`?flatId=${f101}`)).toEqual([first.id]);
    expect(await ids(`?limit=1&cursor=${last.id}`)).toEqual([first.id]);
    const backwards = await owner.get('/expenses?from=2026-12-05&to=2026-12-01');
    expect(backwards.status).toBe(400);
    expect(backwards.body.error.details[0].path).toEqual(['to']);
  });

  it('no tenant sees any of it', async () => {
    const { id } = await add();
    const tenant = api(await tokenOf(await newTenant(token, 'Priya', 'priya@example.com')));
    expect((await tenant.get('/expenses')).status).toBe(403);
    expect((await tenant.get(`/expenses/${id}`)).status).toBe(403);
    expect((await tenant.post('/expenses', body())).status).toBe(403);
    expect((await tenant.patch(`/expenses/${id}`, { amountPaise: 1 })).status).toBe(403);
    expect((await tenant.post(`/expenses/${id}/void`, { reason: 'x' })).status).toBe(403);
  });
});
