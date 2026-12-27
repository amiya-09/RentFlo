import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { queuedFor, sendDue } from '../../test/emailHelpers.js';
import { ownerDoes, raiseAs, raiseAsOwner, requestBody } from '../../test/maintenanceHelpers.js';
import {
  countStatements,
  portalWorld,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api, archiveBuilding, archiveFlat } from '../../test/propertyHelpers.js';

// The Owner's side of maintenance requests (SPEC rule 4), and the emails both sides get.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

let world: PortalWorld;
let owner: ReturnType<typeof api>;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  world = await portalWorld();
  owner = api(world.owner);
});

async function placeOf(leaseId: string) {
  const { flat } = await prisma.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { flat: { select: { id: true, floor: { select: { buildingId: true } } } } },
  });
  return { flatId: flat.id, buildingId: flat.floor.buildingId };
}

describe('raising', () => {
  it("a flat's request belongs to whoever lives there, and they hear about it", async () => {
    const { flatId, buildingId } = await placeOf(world.home);
    const res = await owner.post('/maintenance', requestBody({ flatId, priority: 'HIGH' }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      created: true,
      request: {
        title: 'Leaking tap',
        status: 'OPEN',
        priority: 'HIGH',
        building: { id: buildingId },
        flat: { id: flatId, number: '101' },
        leaseId: world.home,
        raisedBy: null,
        closesAt: null,
        allowedActions: ['EDIT', 'START', 'RESOLVE', 'CANCEL', 'COMMENT'],
        timeline: [{ kind: 'STATUS_CHANGE', fromStatus: null, toStatus: 'OPEN' }],
        expenses: [],
        expensesTotalPaise: 0,
      },
    });
    const { messages } = await sendDue();
    expect(messages.map((message) => message.to).sort()).toEqual([
      'arjun@example.com',
      'priya@example.com',
    ]);
    expect(messages[0]!.text).toContain('Your landlord raised it:');
  });

  it('an empty flat and a common area are for the Owner alone', async () => {
    const { buildingId } = await placeOf(world.home);
    const empty = await raiseAsOwner(world.owner, { flatId: world.f103 });
    const lift = await raiseAsOwner(world.owner, { buildingId }, { title: 'Lift stuck' });
    for (const [{ id }, flat] of [
      [empty, { number: '103' }],
      [lift, null],
    ] as const) {
      const { request } = (await owner.get(`/maintenance/${id}`)).body;
      expect(request.leaseId).toBeNull();
      if (flat === null) expect(request.flat).toBeNull();
      else expect(request.flat).toMatchObject(flat);
    }
    expect(await queuedFor('MAINTENANCE_UPDATE')).toEqual([]);
  });

  it('refuses an archived or unknown place, both places, and none', async () => {
    const { buildingId } = await placeOf(world.home);
    await archiveFlat(world.f103);
    const flat = await owner.post('/maintenance', requestBody({ flatId: world.f103 }));
    expect(flat.status).toBe(409);
    expect(flat.body.error).toMatchObject({ code: 'ARCHIVED', details: [{ path: ['flatId'] }] });
    const unknown = await owner.post('/maintenance', requestBody({ flatId: randomUUID() }));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.details[0].path).toEqual(['flatId']);
    const both = { flatId: world.f104, buildingId };
    expect((await owner.post('/maintenance', requestBody(both))).status).toBe(400);
    expect((await owner.post('/maintenance', requestBody())).status).toBe(400);
    await archiveBuilding(buildingId);
    const building = await owner.post('/maintenance', requestBody({ buildingId }));
    expect(building.status).toBe(409);
    expect(building.body.error.details[0].path).toEqual(['buildingId']);
    expect(await prisma.maintenanceRequest.count()).toBe(0);
  });

  it('the same form sent again raises nothing new; the same id for something else is refused', async () => {
    const body = requestBody({ flatId: world.f103 });
    const first = await owner.post('/maintenance', body);
    const again = await owner.post('/maintenance', body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, request: { id: first.body.request.id } });
    const other = await owner.post('/maintenance', { ...body, title: 'Broken window' });
    expect(other.status).toBe(400);
    expect(other.body.error.details[0].path).toEqual(['requestId']);
  });
});

describe('the way through', () => {
  it('start, resolve, confirm: each step in the timeline, and an email to the other side', async () => {
    const { id, number } = await raiseAs(world.priya, world.home, { priority: 'URGENT' });
    const raised = (await sendDue()).messages;
    expect(raised.map((message) => message.to)).toEqual(['owner@example.com']);
    expect(raised[0]!.subject).toBe(`Urgent: Request #${number} raised: Leaking tap`);
    expect(raised[0]!.text).toContain('Priya Sharma raised it:');

    await ownerDoes(world.owner, id, 'start', {
      vendorName: 'Sharma Plumbing',
      vendorPhone: '98765 43210',
      scheduledFor: '2027-01-14T10:30:00+05:30',
    });
    const started = (await sendDue()).messages;
    expect(started).toHaveLength(2);
    expect(started[0]!.text).toContain('Who is coming: Sharma Plumbing, 98765 43210');
    expect(started[0]!.text).toContain('Planned for 14 January 2027, 10:30');

    const resolved = await ownerDoes(world.owner, id, 'resolve', { note: 'New washer.' });
    expect(resolved.status).toBe('RESOLVED');
    expect(new Date(resolved.closesAt).getTime() - new Date(resolved.resolvedAt).getTime()).toBe(
      7 * 86_400_000,
    );
    expect(resolved.allowedActions).toEqual(['COMMENT']);
    const done = (await sendDue()).messages;
    expect(done[0]!.subject).toBe(`Request #${number} resolved: Leaking tap`);
    expect(done[0]!.text).toContain('New washer.');

    const confirmed = await api(await tokenOf(world.arjun)).post(
      `/me/maintenance/${id}/confirm`,
      {},
    );
    expect(confirmed.body.request.status).toBe('CLOSED');
    const closed = (await sendDue()).messages;
    expect(closed.map((message) => message.to)).toEqual(['owner@example.com']);
    expect(closed[0]!.text).toContain("Arjun Mehta confirmed that it's done.");

    const { request } = (await owner.get(`/maintenance/${id}`)).body;
    expect(
      request.timeline.map((e: { toStatus: string; by: object }) => [e.toStatus, e.by]),
    ).toEqual([
      ['OPEN', { type: 'TENANT', name: 'Priya Sharma' }],
      ['IN_PROGRESS', { type: 'OWNER', name: null }],
      ['RESOLVED', { type: 'OWNER', name: null }],
      ['CLOSED', { type: 'TENANT', name: 'Arjun Mehta' }],
    ]);
  });

  it('a quick fix goes straight to resolved, and a rejection needs a reason', async () => {
    const quick = await raiseAs(world.priya, world.home);
    expect((await owner.post(`/maintenance/${quick.id}/resolve`, {})).status).toBe(400);
    expect((await ownerDoes(world.owner, quick.id, 'resolve', { note: 'Done.' })).status).toBe(
      'RESOLVED',
    );
    const other = await raiseAs(world.priya, world.home);
    const bare = await owner.post(`/maintenance/${other.id}/cancel`, {});
    expect(bare.status).toBe(400);
    expect(bare.body.error.details[0].path).toEqual(['reason']);
    await sendDue();
    await ownerDoes(world.owner, other.id, 'cancel', { reason: 'Same as #1.' });
    expect((await sendDue()).messages[0]!.text).toContain('Same as #1.');
  });

  it('refuses what the status does not allow, and says why', async () => {
    const theirs = await raiseAs(world.priya, world.home);
    await ownerDoes(world.owner, theirs.id, 'start');
    const cancel = await owner.post(`/maintenance/${theirs.id}/cancel`, { reason: 'No.' });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toMatchObject({
      code: 'INVALID_STATUS',
      message: `Request #${theirs.number} is IN_PROGRESS, so it can't be cancelled.`,
    });
    await ownerDoes(world.owner, theirs.id, 'resolve', { note: 'Done.' });
    const close = await owner.post(`/maintenance/${theirs.id}/close`, {});
    expect(close.status).toBe(409);
    expect(close.body.error.message).toContain('The tenants confirm request');
    expect((await owner.patch(`/maintenance/${theirs.id}`, { priority: 'LOW' })).status).toBe(409);

    const mine = await raiseAsOwner(world.owner, { flatId: world.f103 });
    await ownerDoes(world.owner, mine.id, 'resolve', { note: 'Done.' });
    expect((await ownerDoes(world.owner, mine.id, 'close')).status).toBe('CLOSED');
    for (const [action, body] of [
      ['start', {}],
      ['resolve', { note: 'x' }],
      ['close', {}],
      ['comments', { note: 'x' }],
    ] as const) {
      expect((await owner.post(`/maintenance/${mine.id}/${action}`, body)).status).toBe(409);
    }
    const unknown = randomUUID();
    expect((await owner.get(`/maintenance/${unknown}`)).status).toBe(404);
    expect((await owner.post(`/maintenance/${unknown}/start`, {})).status).toBe(404);
  });

  it('edits and comments send no email', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    await sendDue();
    const edited = await owner.patch(`/maintenance/${id}`, {
      priority: 'LOW',
      vendorName: 'Ravi',
      scheduledFor: '2027-01-14T10:30:00Z',
    });
    expect(edited.body.request).toMatchObject({
      priority: 'LOW',
      vendorName: 'Ravi',
      scheduledFor: '2027-01-14T10:30:00.000Z',
    });
    const cleared = await owner.patch(`/maintenance/${id}`, { vendorName: null });
    expect(cleared.body.request.vendorName).toBeNull();
    expect((await owner.patch(`/maintenance/${id}`, {})).status).toBe(400);
    expect((await owner.patch(`/maintenance/${id}`, { status: 'CLOSED' })).status).toBe(400);
    const comment = await owner.post(`/maintenance/${id}/comments`, { note: 'Tuesday?' });
    expect(comment.status).toBe(201);
    expect(comment.body.request.timeline.at(-1)).toMatchObject({
      kind: 'COMMENT',
      note: 'Tuesday?',
      by: { type: 'OWNER' },
    });
    expect((await sendDue()).messages).toEqual([]);
  });
});

describe('the list', () => {
  it('filters, pages newest first, and asks the database a fixed number of times', async () => {
    const { buildingId } = await placeOf(world.home);
    const tap = await raiseAs(world.priya, world.home, { priority: 'URGENT' });
    const lift = await raiseAsOwner(world.owner, { buildingId }, { category: 'APPLIANCE' });
    const wall = await raiseAsOwner(world.owner, { flatId: world.f103 });
    await ownerDoes(world.owner, wall.id, 'resolve', { note: 'Done.' });
    const ids = async (query: string) =>
      (await owner.get(`/maintenance${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await ids('')).toEqual([wall.id, lift.id, tap.id]);
    expect(await ids('?open=true')).toEqual([lift.id, tap.id]);
    expect(await ids('?open=false')).toEqual([wall.id]);
    expect(await ids('?status=RESOLVED')).toEqual([wall.id]);
    expect(await ids('?priority=URGENT')).toEqual([tap.id]);
    expect(await ids('?category=APPLIANCE')).toEqual([lift.id]);
    expect(await ids(`?flatId=${world.f103}`)).toEqual([wall.id]);
    expect(await ids(`?buildingId=${randomUUID()}`)).toEqual([]);
    expect((await owner.get('/maintenance?status=DONE')).status).toBe(400);
    const page = (await owner.get('/maintenance?limit=2')).body;
    expect(page.nextCursor).toBe(lift.id);
    expect(await ids(`?limit=2&cursor=${page.nextCursor}`)).toEqual([tap.id]);

    const list = () => owner.get('/maintenance');
    const before = await countStatements(list);
    await raiseAs(world.meera, world.other);
    await raiseAs(world.arjun, world.home);
    expect(await countStatements(list)).toBe(before);
  });

  it('is the Owner’s alone', async () => {
    const asTenant = api(await tokenOf(world.priya));
    const { id } = await raiseAs(world.priya, world.home);
    expect((await asTenant.get('/maintenance')).status).toBe(403);
    expect((await asTenant.get(`/maintenance/${id}`)).status).toBe(403);
    expect((await asTenant.post(`/maintenance/${id}/start`, {})).status).toBe(403);
  });
});

it('a building with a request cannot be deleted', async () => {
  const { buildingId } = await placeOf(world.home);
  await raiseAsOwner(world.owner, { buildingId });
  await prisma.leaseTenant.deleteMany();
  await prisma.lease.deleteMany({ where: { previousLeaseId: { not: null } } });
  await prisma.lease.deleteMany();
  const res = await owner.delete(`/buildings/${buildingId}`);
  expect(res.status).toBe(409);
  expect(res.body.error.message).toContain('maintenance requests');
});
