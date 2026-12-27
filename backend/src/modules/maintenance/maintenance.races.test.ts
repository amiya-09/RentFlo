import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  ownerDoes,
  raiseAs,
  raiseAsOwner,
  requestBody,
  resolvedDaysAgo,
} from '../../test/maintenanceHelpers.js';
import { portalWorld, tokenOf, type PortalWorld } from '../../test/portalHelpers.js';
import { api, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { lockFlatForUpdate } from '../property/property.locks.js';
import { closeResolvedRequests } from './maintenance.autoClose.js';
import { lockRequest } from './maintenance.write.js';

// Closing what nobody reopened, and two people acting on a request at the same moment.

vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
vi.mock('../property/property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../property/property.locks.js')>();
  return { ...actual, lockFlatForUpdate: vi.fn(actual.lockFlatForUpdate) };
});
vi.mock('./maintenance.write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./maintenance.write.js')>();
  return { ...actual, lockRequest: vi.fn(actual.lockRequest) };
});
const realLeases = await vi.importActual<typeof import('../leases/leases.locks.js')>(
  '../leases/leases.locks.js',
);
const realProperty = await vi.importActual<typeof import('../property/property.locks.js')>(
  '../property/property.locks.js',
);
const realWrite =
  await vi.importActual<typeof import('./maintenance.write.js')>('./maintenance.write.js');

let world: PortalWorld;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  world = await portalWorld();
});

const statusOf = async (id: string) =>
  (await prisma.maintenanceRequest.findUniqueOrThrow({ where: { id } })).status;
const closings = (requestId: string) =>
  prisma.maintenanceEvent.count({ where: { requestId, toStatus: 'CLOSED' } });

describe('closing after 7 days', () => {
  it('closes only what was resolved 7 days ago, once, and emails nobody', async () => {
    const old = await raiseAs(world.priya, world.home);
    const recent = await raiseAs(world.priya, world.home);
    const open = await raiseAs(world.priya, world.home);
    const common = await raiseAsOwner(world.owner, { flatId: world.f103 });
    for (const { id } of [old, recent, common]) {
      await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
    }
    await resolvedDaysAgo(old.id, 7);
    await resolvedDaysAgo(common.id, 30);
    await resolvedDaysAgo(recent.id, 6.99);
    await prisma.notificationLog.deleteMany();

    expect(await closeResolvedRequests(new Date())).toEqual({ closed: 2, failed: 0 });
    expect(await closeResolvedRequests(new Date())).toEqual({ closed: 0, failed: 0 });
    expect(await Promise.all([old, recent, open, common].map(({ id }) => statusOf(id)))).toEqual([
      'CLOSED',
      'RESOLVED',
      'OPEN',
      'CLOSED',
    ]);
    const last = await prisma.maintenanceEvent.findFirstOrThrow({
      where: { requestId: old.id },
      orderBy: { id: 'desc' },
    });
    expect(last).toMatchObject({ toStatus: 'CLOSED', actorType: 'SYSTEM', actorUserId: null });
    expect(await prisma.notificationLog.count()).toBe(0);
    const seen = await api(await tokenOf(world.priya)).get(`/me/maintenance/${old.id}`);
    expect(seen.body.request.timeline.at(-1).by).toEqual({
      type: 'SYSTEM',
      name: null,
      isMe: false,
    });
  });

  it('one that fails does not stop the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
      const { id } = await raiseAsOwner(world.owner, { flatId: world.f103 });
      await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
      await resolvedDaysAgo(id, 8);
      ids.push(id);
    }
    vi.mocked(lockRequest).mockRejectedValueOnce(new Error('connection lost'));
    expect(await closeResolvedRequests(new Date())).toEqual({ closed: 1, failed: 1 });
    expect(await closeResolvedRequests(new Date())).toEqual({ closed: 1, failed: 0 });
    expect(await Promise.all(ids.map(statusOf))).toEqual(['CLOSED', 'CLOSED']);
  });
});

describe('at the same moment', () => {
  it('race: a tenant confirming while the nightly job closes it: it closes once', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
    await resolvedDaysAgo(id, 7);
    const priya = api(await tokenOf(world.priya));
    const locked = pauseAfter(vi.mocked(lockRequest), realWrite.lockRequest);
    const run = track(closeResolvedRequests(new Date()));
    await locked;
    const confirm = await priya.post(`/me/maintenance/${id}/confirm`, {});
    expect(confirm.status).toBe(409);
    expect(await run.promise).toEqual({ closed: 1, failed: 0 });
    expect(await closings(id)).toBe(1);
  });

  it('race: the nightly job finds one that a tenant is just confirming: it closes once', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
    await resolvedDaysAgo(id, 7);
    const priya = api(await tokenOf(world.priya));
    const locked = pauseAfter(vi.mocked(lockRequest), realWrite.lockRequest);
    const confirm = track(priya.post(`/me/maintenance/${id}/confirm`, {}));
    await locked;
    const run = await closeResolvedRequests(new Date());
    expect(run).toEqual({ closed: 0, failed: 0 });
    expect((await confirm.promise).status).toBe(200);
    expect(await closings(id)).toBe(1);
  });

  it('race: five clicks on Start start it once', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    const answers = await Promise.all(
      [1, 2, 3, 4, 5].map(() => api(world.owner).post(`/maintenance/${id}/start`, {})),
    );
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(await prisma.maintenanceEvent.count({ where: { toStatus: 'IN_PROGRESS' } })).toBe(1);
  });

  it('race: a request waits for the archive of its flat, then is refused', async () => {
    const locked = pauseAfter(vi.mocked(lockFlatForUpdate), realProperty.lockFlatForUpdate);
    const archive = track(api(world.owner).post(`/flats/${world.f103}/archive`, {}));
    await locked;
    const raise = track(api(world.owner).post('/maintenance', requestBody({ flatId: world.f103 })));
    await wait(200);
    expect(raise.isDone()).toBe(false);
    expect((await archive.promise).status).toBe(200);
    const refused = await raise.promise;
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ARCHIVED');
  });

  it('race: a request waits for the end of the lease, then is refused', async () => {
    const priya = api(await tokenOf(world.priya));
    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLeases.lockLeaseForUpdate);
    const end = track(
      api(world.owner).post(`/leases/${world.home}/end`, { moveOutDate: '2026-12-01' }),
    );
    await locked;
    const raise = track(priya.post('/me/maintenance', requestBody({ leaseId: world.home })));
    const mine = track(
      api(world.owner).post(
        '/maintenance',
        requestBody({
          flatId: (await prisma.lease.findUniqueOrThrow({ where: { id: world.home } })).flatId,
        }),
      ),
    );
    await wait(200);
    expect(raise.isDone()).toBe(false);
    expect(mine.isDone()).toBe(false);
    expect((await end.promise).status, JSON.stringify((await end.promise).body)).toBe(200);
    expect((await raise.promise).status).toBe(409);
    // The Owner's goes in, as one for an empty flat.
    expect((await mine.promise).body.request.leaseId).toBeNull();
  });
});
