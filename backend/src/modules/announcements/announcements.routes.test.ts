import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { queuedFor, sendDue } from '../../test/emailHelpers.js';
import { addLeaseWithRoster, newTenant } from '../../test/leaseHelpers.js';
import { portalWorld, primary, tokenOf, type PortalWorld } from '../../test/portalHelpers.js';
import {
  api,
  archiveBuilding,
  newBuilding,
  newFlat,
  newFloor,
} from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockBuildingForShare } from '../property/property.locks.js';

// Notices to one building or all. Priya, Arjun and Meera live in Sunrise, Asha has moved out of it,
// and Ravi lives in Moonlight.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

vi.mock('../property/property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../property/property.locks.js')>();
  return { ...actual, lockBuildingForShare: vi.fn(actual.lockBuildingForShare) };
});
const realLocks = await vi.importActual<typeof import('../property/property.locks.js')>(
  '../property/property.locks.js',
);

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

let world: PortalWorld;
let owner: ReturnType<typeof api>;
let sunrise: string;
let moonlight: string;
let ravi: string;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  world = await portalWorld();
  owner = api(world.owner);
  sunrise = (await prisma.building.findFirstOrThrow()).id;
  moonlight = await newBuilding(world.owner, { name: 'Moonlight' });
  const floor = await newFloor(world.owner, moonlight, { number: 1 });
  const flat = await newFlat(world.owner, floor, { number: '1' });
  ravi = await newTenant(world.owner, 'Ravi', 'ravi@example.com');
  await addLeaseWithRoster(flat, 'ACTIVE', [primary(ravi)]);
});

async function draft(buildingId: string | null, extra: object = {}) {
  const res = await owner.post('/announcements', {
    title: 'Water off on Monday',
    body: 'From 10:00 to 12:00.',
    buildingId,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.announcement;
}
async function published(buildingId: string | null, extra: object = {}): Promise<string> {
  const { id } = await draft(buildingId, extra);
  expect((await owner.post(`/announcements/${id}/publish`, {})).status).toBe(200);
  return id;
}
async function seenBy(tenantId: string): Promise<string[]> {
  const res = await api(await tokenOf(tenantId)).get('/me/announcements');
  expect(res.status).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id);
}

describe('who sees what', () => {
  it("a tenant is never shown another building's, and one who moved out sees none", async () => {
    const here = await published(sunrise);
    const there = await published(moonlight);
    const everywhere = await published(null);
    expect(await seenBy(world.priya)).toEqual([everywhere, here]);
    expect(await seenBy(world.meera)).toEqual([everywhere, here]);
    expect(await seenBy(ravi)).toEqual([everywhere, there]);
    expect(await seenBy(world.asha)).toEqual([]);
    const client = api(await tokenOf(world.priya));
    const sent = JSON.stringify((await client.get('/me/announcements')).body);
    for (const secret of [there, moonlight, 'Moonlight', sunrise]) {
      expect(sent).not.toContain(secret);
    }
    // There is no route for one of them, and the Owner's routes are the Owner's.
    expect((await client.get(`/me/announcements/${there}`)).status).toBe(404);
    expect((await client.get('/announcements')).status).toBe(403);
    expect((await client.post(`/announcements/${there}/archive`, {})).status).toBe(403);
  });

  it('drafts, expired and archived ones are hidden; pinned ones come first', async () => {
    await draft(sunrise);
    const pinned = await published(sunrise, { isPinned: true });
    const expiring = await published(sunrise, { expiresAt: inHours(1) });
    const newest = await published(sunrise);
    expect(await seenBy(world.priya)).toEqual([pinned, newest, expiring]);
    await prisma.announcement.update({
      where: { id: expiring },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    const archived = await owner.post(`/announcements/${newest}/archive`, {});
    expect(archived.body.announcement).toMatchObject({ state: 'ARCHIVED', allowedActions: [] });
    expect(await seenBy(world.priya)).toEqual([pinned]);
    const mine = await api(await tokenOf(world.priya)).get('/me/announcements');
    expect(mine.body.items[0]).toEqual({
      id: pinned,
      title: 'Water off on Monday',
      body: 'From 10:00 to 12:00.',
      isPinned: true,
      building: { name: 'Sunrise Apartments' },
      publishedAt: expect.any(String),
    });
  });

  it('a draft or cancelled lease is not living there', async () => {
    await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.asha)]);
    await published(null);
    expect(await seenBy(world.asha)).toEqual([]);
    expect(await queuedFor('ANNOUNCEMENT')).not.toContain('asha@example.com');
  });
});

describe('publishing', () => {
  it('emails everybody living there once; later edits email nobody', async () => {
    // Arjun has a second home in the building, and still gets one email.
    await addLeaseWithRoster(world.f104, 'ACTIVE', [primary(world.arjun)]);
    const { id } = await draft(sunrise);
    expect(await queuedFor('ANNOUNCEMENT')).toEqual([]);
    const res = await owner.post(`/announcements/${id}/publish`, {});
    expect(res.body).toMatchObject({
      emailed: 3,
      warnings: [],
      announcement: { state: 'PUBLISHED', allowedActions: ['EDIT', 'ARCHIVE'] },
    });
    const { messages } = await sendDue();
    expect(messages.map((message) => message.to).sort()).toEqual([
      'arjun@example.com',
      'meera@example.com',
      'priya@example.com',
    ]);
    expect(messages[0]!.subject).toBe('Water off on Monday');
    expect(messages[0]!.text).toContain('From 10:00 to 12:00.');

    const edit = await owner.patch(`/announcements/${id}`, { body: 'From 14:00 instead.' });
    expect(edit.status).toBe(200);
    const again = await owner.post(`/announcements/${id}/publish`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATUS');
    expect((await sendDue()).messages).toEqual([]);
  });

  it('race: two clicks publish and email once', async () => {
    const { id } = await draft(sunrise);
    // The first has checked that it's a draft, and holds it.
    const checked = pauseAfter(vi.mocked(lockBuildingForShare), realLocks.lockBuildingForShare);
    const first = track(owner.post(`/announcements/${id}/publish`, {}));
    await checked;
    const second = await owner.post(`/announcements/${id}/publish`, {});
    expect(second.status).toBe(409);
    expect((await first.promise).status).toBe(200);
    expect(await queuedFor('ANNOUNCEMENT')).toHaveLength(3);
  });

  it('warns when nobody lives there', async () => {
    const empty = await newBuilding(world.owner, { name: 'Empty' });
    const { id } = await draft(empty);
    const res = await owner.post(`/announcements/${id}/publish`, {});
    expect(res.body).toMatchObject({ emailed: 0, warnings: [{ code: 'NO_RECIPIENTS' }] });
  });

  it('emails still waiting are dropped when it is archived or expires first', async () => {
    const archived = await published(sunrise);
    await owner.post(`/announcements/${archived}/archive`, {});
    const expired = await published(moonlight, { expiresAt: inHours(1) });
    await prisma.announcement.update({
      where: { id: expired },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    const { run, messages } = await sendDue();
    expect(messages).toEqual([]);
    expect(run.skipped).toBe(4);
  });
});

describe('writing and changing', () => {
  it('refuses bad drafts at the field', async () => {
    const noScope = { title: 'Hello', body: 'World' };
    const good = { ...noScope, buildingId: null };
    const cases: [object, string][] = [
      [noScope, 'buildingId'],
      [{ ...good, title: ' ' }, 'title'],
      [{ ...good, title: 'Two\nlines' }, 'title'],
      [{ ...good, body: '' }, 'body'],
      [{ ...good, expiresAt: '2020-01-01T00:00:00Z' }, 'expiresAt'],
      [{ ...good, expiresAt: '2027-01-01' }, 'expiresAt'],
    ];
    for (const [body, field] of cases) {
      const res = await owner.post('/announcements', body);
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toEqual([field]);
    }
    const unknown = await owner.post('/announcements', { ...good, buildingId: randomUUID() });
    expect(unknown.status).toBe(404);
    await archiveBuilding(moonlight);
    const archived = await owner.post('/announcements', { ...good, buildingId: moonlight });
    expect(archived.status).toBe(409);
    expect(archived.body.error).toMatchObject({
      code: 'ARCHIVED',
      details: [{ path: ['buildingId'] }],
    });
  });

  it('a draft can move to another building, a published one cannot', async () => {
    const { id } = await draft(sunrise);
    const moved = await owner.patch(`/announcements/${id}`, { buildingId: moonlight });
    expect(moved.body.announcement.building).toEqual({ id: moonlight, name: 'Moonlight' });
    await owner.post(`/announcements/${id}/publish`, {});
    const res = await owner.patch(`/announcements/${id}`, { buildingId: null });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_STATUS',
      details: [{ path: ['buildingId'] }],
    });
    const same = await owner.patch(`/announcements/${id}`, {
      buildingId: moonlight,
      isPinned: true,
    });
    expect(same.status).toBe(200);
  });

  it('a draft whose expiry has passed is not published; an archived one never changes', async () => {
    const { id } = await draft(sunrise, { expiresAt: inHours(1) });
    await prisma.announcement.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    const late = await owner.post(`/announcements/${id}/publish`, {});
    expect(late.status).toBe(400);
    expect(late.body.error.details[0].path).toEqual(['expiresAt']);
    await owner.post(`/announcements/${id}/archive`, {});
    for (const res of [
      await owner.patch(`/announcements/${id}`, { title: 'New' }),
      await owner.post(`/announcements/${id}/publish`, {}),
      await owner.post(`/announcements/${id}/archive`, {}),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ARCHIVED');
    }
    expect((await owner.post(`/announcements/${randomUUID()}/publish`, {})).status).toBe(404);
  });

  it('lists drafts, newest first, archived ones only on request', async () => {
    const first = await draft(sunrise);
    const second = await draft(null);
    await owner.post(`/announcements/${first.id}/archive`, {});
    const ids = async (query = '') =>
      (await owner.get(`/announcements${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await ids()).toEqual([second.id]);
    expect(await ids('?archived=true')).toEqual([second.id, first.id]);
    expect(await ids(`?archived=true&buildingId=${sunrise}`)).toEqual([first.id]);
    expect(await ids('?archived=true&limit=1')).toEqual([second.id]);
    expect(second).toMatchObject({ state: 'DRAFT', building: null, isPinned: false });
  });
});
