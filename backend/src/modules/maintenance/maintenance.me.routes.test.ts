import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { queuedFor } from '../../test/emailHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import {
  ownerDoes,
  raiseAs,
  raiseAsOwner,
  requestBody,
  resolvedDaysAgo,
} from '../../test/maintenanceHelpers.js';
import {
  portalWorld,
  primary,
  privateValues,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { RAISE_LIMIT } from './raiseRateLimit.js';

// The tenants' side: their household's requests, and nobody else's.
//
// The world (portalHelpers): Priya and Arjun live in 101 (`home`), which renewed `old`, where Arjun
// lived with Asha. Asha has moved out. Meera lives in 102 (`other`).

let world: PortalWorld;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  world = await portalWorld();
});

const as = async (tenantId: string) => api(await tokenOf(tenantId));

async function idsFor(tenantId: string, query = ''): Promise<string[]> {
  const res = await (await as(tenantId)).get(`/me/maintenance${query}`);
  expect(res.status).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id);
}

// Every route that takes a request's id.
async function answersFor(tenantId: string, id: string) {
  const client = await as(tenantId);
  const path = `/me/maintenance/${id}`;
  return [
    await client.get(path),
    await client.post(`${path}/cancel`, {}),
    await client.post(`${path}/confirm`, {}),
    await client.post(`${path}/reopen`, { reason: 'Still leaking' }),
    await client.post(`${path}/comments`, { note: 'Hello' }),
  ];
}

describe('another household', () => {
  it('is refused on every route, exactly as if the request did not exist', async () => {
    const mine = await raiseAs(world.priya, world.home);
    const theirs = await raiseAs(world.meera, world.other);
    const before = await prisma.maintenanceEvent.count();
    const unknown = await answersFor(world.meera, randomUUID());
    const refused = await answersFor(world.meera, mine.id);
    expect(refused.map((res) => res.status)).toEqual([404, 404, 404, 404, 404]);
    expect(refused.map((res) => res.body)).toEqual(unknown.map((res) => res.body));
    expect(await idsFor(world.meera)).toEqual([theirs.id]);
    expect(await idsFor(world.priya)).toEqual([mine.id]);
    expect(await prisma.maintenanceEvent.count()).toBe(before);
  });

  it("can't have a request raised on its lease, nor read one through a used request id", async () => {
    const meera = await as(world.meera);
    for (const leaseId of [world.home, world.old, randomUUID()]) {
      const res = await meera.post('/me/maintenance', requestBody({ leaseId }));
      expect(res.status).toBe(404);
      expect(res.body.error.details).toEqual([{ path: ['leaseId'], message: 'Lease not found' }]);
    }
    const body = requestBody({ leaseId: world.home });
    expect((await (await as(world.priya)).post('/me/maintenance', body)).status).toBe(201);
    const stolen = await meera.post('/me/maintenance', { ...body, leaseId: world.other });
    expect(stolen.status).toBe(400);
    expect(stolen.body).not.toHaveProperty('request');
    expect(await prisma.maintenanceRequest.count()).toBe(1);
  });

  it("the flat's next tenants see nothing of the last ones, and the last ones nothing of theirs", async () => {
    const before = await raiseAs(world.meera, world.other);
    await prisma.lease.update({
      where: { id: world.other },
      data: {
        status: 'ENDED',
        moveOutDate: new Date('2026-11-30'),
        endReason: 'MOVED_OUT',
        endedAt: new Date(),
      },
    });
    const { flatId } = await prisma.lease.findUniqueOrThrow({ where: { id: world.other } });
    // Asha moves into Meera's old flat: a new lease, not a renewal.
    const next = await addLeaseWithRoster(flatId, 'ACTIVE', [primary(world.asha)]);
    const after = await raiseAs(world.asha, next);
    expect(await idsFor(world.asha)).toEqual([after.id]);
    expect((await answersFor(world.asha, before.id)).map((res) => res.status)).toEqual([
      404, 404, 404, 404, 404,
    ]);
    expect(await idsFor(world.meera)).toEqual([before.id]);
    expect((await (await as(world.meera)).get(`/me/maintenance/${after.id}`)).status).toBe(404);
  });

  it('an empty flat and a common area show up for no tenant', async () => {
    const { flat } = await prisma.lease.findUniqueOrThrow({
      where: { id: world.home },
      select: { flat: { select: { floor: { select: { buildingId: true } } } } },
    });
    const lift = await raiseAsOwner(world.owner, { buildingId: flat.floor.buildingId });
    const empty = await raiseAsOwner(world.owner, { flatId: world.f103 });
    for (const tenantId of [world.priya, world.arjun, world.meera, world.asha]) {
      expect(await idsFor(tenantId)).toEqual([]);
      for (const { id } of [lift, empty]) {
        expect((await (await as(tenantId)).get(`/me/maintenance/${id}`)).status).toBe(404);
      }
    }
  });
});

describe('the household, renewals included', () => {
  // Raised while Arjun and Asha lived there, before the renewal.
  async function oldRequest() {
    const request = await raiseAs(world.arjun, world.home);
    await prisma.maintenanceRequest.update({
      where: { id: request.id },
      data: { leaseId: world.old },
    });
    return request;
  }

  it('carries on after a renewal: those living there act, whoever left only reads', async () => {
    const { id } = await oldRequest();
    expect(await idsFor(world.arjun)).toEqual([id]);
    expect(await idsFor(world.priya)).toEqual([id]); // she joined at the renewal
    expect(await idsFor(world.asha)).toEqual([id]);
    expect(await idsFor(world.meera)).toEqual([]);

    const asha = await answersFor(world.asha, id);
    expect(asha.map((res) => res.status)).toEqual([200, 409, 409, 409, 409]);
    expect(asha[0]!.body.request.allowedActions).toEqual([]);
    expect(asha[1]!.body.error).toMatchObject({ code: 'INVALID_STATUS' });
    expect(asha[1]!.body.error.message).toContain('You no longer live here');

    await prisma.notificationLog.deleteMany();
    await ownerDoes(world.owner, id, 'start');
    expect(await queuedFor('MAINTENANCE_UPDATE')).toEqual([
      'arjun@example.com',
      'priya@example.com',
    ]);
    const comment = await (
      await as(world.priya)
    ).post(`/me/maintenance/${id}/comments`, { note: 'Mornings are best.' });
    expect(comment.status).toBe(201);
  });

  it('a request from the renewed lease is not for somebody who left before it', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    expect((await answersFor(world.asha, id)).map((res) => res.status)).toEqual([
      404, 404, 404, 404, 404,
    ]);
  });

  it('a draft lease shows nothing yet, its renewed household included', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    const { flatId } = await prisma.lease.findUniqueOrThrow({ where: { id: world.home } });
    // Meera is to join 101 at its next renewal, which is still a draft.
    await addLeaseWithRoster(flatId, 'DRAFT', [primary(world.meera)], {
      startDate: '2027-01-01',
      endDate: '2027-12-31',
      previousLeaseId: world.home,
    });
    expect(await idsFor(world.meera)).toEqual([]);
    expect((await answersFor(world.meera, id)).map((res) => res.status)).toEqual([
      404, 404, 404, 404, 404,
    ]);
    await prisma.notificationLog.deleteMany();
    await ownerDoes(world.owner, id, 'start');
    expect(await queuedFor('MAINTENANCE_UPDATE')).not.toContain('meera@example.com');
  });

  it('nobody is emailed once the household has moved out', async () => {
    const { id } = await raiseAs(world.meera, world.other);
    await prisma.lease.update({
      where: { id: world.other },
      data: {
        status: 'ENDED',
        moveOutDate: new Date('2026-11-30'),
        endReason: 'MOVED_OUT',
        endedAt: new Date(),
      },
    });
    await prisma.notificationLog.deleteMany();
    await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
    expect(await queuedFor('MAINTENANCE_UPDATE')).toEqual([]);
    const raise = await (
      await as(world.meera)
    ).post('/me/maintenance', requestBody({ leaseId: world.other }));
    expect(raise.status).toBe(409);
    expect(raise.body.error).toMatchObject({
      code: 'INVALID_STATUS',
      details: [{ path: ['leaseId'] }],
    });
  });

  it('shows names, never ids, contact details or costs', async () => {
    const secrets = await privateValues([world.priya, world.arjun]);
    const { id } = await raiseAs(world.arjun, world.home);
    await api(world.owner).post('/expenses', {
      requestId: randomUUID(),
      category: 'REPAIRS',
      amountPaise: 1_234_500,
      incurredOn: '2026-12-01',
      description: 'Washer and labour',
      payee: 'Secret Plumbing',
      paymentMethod: 'CASH',
      maintenanceRequestId: id,
    });
    const client = await as(world.priya);
    const detail = await client.get(`/me/maintenance/${id}`);
    const { flat, building, raisedBy, timeline } = detail.body.request;
    expect({ flat, building, raisedBy }).toEqual({
      flat: { number: '101' },
      building: { name: 'Sunrise Apartments' },
      raisedBy: { name: 'Arjun Mehta', isMe: false },
    });
    expect(timeline[0].by).toEqual({ type: 'TENANT', name: 'Arjun Mehta', isMe: false });
    const sent = JSON.stringify([detail.body, (await client.get('/me/maintenance')).body]);
    for (const secret of [...secrets, world.home, '1234500', 'Secret Plumbing']) {
      expect(sent).not.toContain(secret);
    }
  });
});

describe('what a tenant can do', () => {
  it('raises once per form, however often it is sent', async () => {
    const priya = await as(world.priya);
    const body = requestBody({ leaseId: world.home });
    const answers = await Promise.all([1, 2, 3].map(() => priya.post('/me/maintenance', body)));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(answers.map((res) => res.body.request.id)).size).toBe(1);
    expect(await queuedFor('MAINTENANCE_UPDATE')).toEqual(['owner@example.com']);
    expect(answers[0]!.body.request).toMatchObject({
      priority: 'MEDIUM',
      raisedBy: { isMe: true },
      allowedActions: ['CANCEL', 'COMMENT'],
    });
  });

  it('withdraws an open one, but not once work has started', async () => {
    const priya = await as(world.priya);
    const open = await raiseAs(world.priya, world.home);
    const gone = await priya.post(`/me/maintenance/${open.id}/cancel`, {});
    expect(gone.body.request).toMatchObject({ status: 'CANCELLED', allowedActions: [] });
    const started = await raiseAs(world.priya, world.home);
    await ownerDoes(world.owner, started.id, 'start');
    const late = await priya.post(`/me/maintenance/${started.id}/cancel`, { reason: 'Fixed it' });
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe(
      `Request #${started.number} is IN_PROGRESS, so it can't be cancelled.`,
    );
  });

  it('reopens within 7 days with a reason, and not after', async () => {
    const priya = await as(world.priya);
    const { id, number } = await raiseAs(world.priya, world.home);
    await ownerDoes(world.owner, id, 'resolve', { note: 'Done.' });
    expect((await priya.post(`/me/maintenance/${id}/reopen`, {})).status).toBe(400);
    const again = await priya.post(`/me/maintenance/${id}/reopen`, { reason: 'Drips again' });
    expect(again.body.request).toMatchObject({
      status: 'OPEN',
      reopenCount: 1,
      resolvedAt: null,
      closesAt: null,
    });
    await ownerDoes(world.owner, id, 'resolve', { note: 'Done, really.' });
    await resolvedDaysAgo(id, 7);
    const shown = await priya.get(`/me/maintenance/${id}`);
    expect(shown.body.request.allowedActions).toEqual(['CONFIRM', 'COMMENT']);
    const late = await priya.post(`/me/maintenance/${id}/reopen`, { reason: 'Drips again' });
    expect(late.status).toBe(409);
    expect(late.body.error.message).toContain(`#${number} was resolved more than 7 days ago`);
    expect((await priya.post(`/me/maintenance/${id}/confirm`, {})).body.request.status).toBe(
      'CLOSED',
    );
  });

  it('filters and pages the list', async () => {
    const first = await raiseAs(world.priya, world.home);
    const second = await raiseAs(world.arjun, world.home);
    await ownerDoes(world.owner, first.id, 'resolve', { note: 'Done.' });
    expect(await idsFor(world.priya, '?open=true')).toEqual([second.id]);
    expect(await idsFor(world.priya, '?status=RESOLVED')).toEqual([first.id]);
    expect(await idsFor(world.priya, '?limit=1')).toEqual([second.id]);
    expect(await idsFor(world.priya, `?limit=1&cursor=${second.id}`)).toEqual([first.id]);
    expect((await (await as(world.priya)).get('/me/maintenance?buildingId=x')).status).toBe(400);
  });

  it(`raises at most ${RAISE_LIMIT} an hour, because each emails the Owner`, async () => {
    const priya = await as(world.priya);
    for (let i = 0; i < RAISE_LIMIT; i += 1) await raiseAs(world.priya, world.home);
    const over = await priya.post('/me/maintenance', requestBody({ leaseId: world.home }));
    expect(over.status).toBe(429);
    await raiseAs(world.arjun, world.home); // his own count
  });

  it('the Owner has no business here', async () => {
    expect((await api(world.owner).get('/me/maintenance')).status).toBe(403);
  });
});
