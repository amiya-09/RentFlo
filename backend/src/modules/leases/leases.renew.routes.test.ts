import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus, LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import {
  addLeaseWithRoster,
  createLease,
  flatsOnOneFloor,
  leaseBody,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, wait, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// Piece 16: renewal drafts (POST /leases/:id/renew), against the real app, test Postgres
// and test Redis. Source leases are inserted directly: there is no activate until Phase 4.
// The fixture's default term is 2026-01-01 to 2026-11-30 (11 months).

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const leaseLockSpy = vi.mocked(lockLeaseForUpdate);

beforeEach(() => {
  fakeMailer.reset();
  leaseLockSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──

async function realLeaseLock() {
  return (await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js'))
    .lockLeaseForUpdate;
}

const ALREADY_RENEWED = {
  code: 'ALREADY_RENEWED',
  message:
    'This lease already has a renewal draft. Edit that draft, or cancel it to start a new one.',
};

function primary(tenantId: string) {
  return { tenantId, role: 'PRIMARY' as LeaseTenantRole };
}

function coTenant(tenantId: string) {
  return { tenantId, role: 'CO_TENANT' as LeaseTenantRole };
}

function renew(owner: string, leaseId: string, body: object = {}) {
  return api(owner).post(`/leases/${leaseId}/renew`, body);
}

// The roster as the API shows it: { id, role }, primary first.
function rosterIds(lease: { tenants: { id: string; role: string }[] }) {
  return lease.tenants.map(({ id, role }) => ({ id, role }));
}

function renewalsOf(leaseId: string) {
  return prisma.lease.findMany({
    where: { previousLeaseId: leaseId },
    select: { id: true, status: true },
    orderBy: { id: 'asc' },
  });
}

// One flat, Priya as the primary tenant, and a source lease in `status`.
async function oneLease(status: LeaseStatus, fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const sourceId = await addLeaseWithRoster(flatId!, status, [primary(priya)], fixture);
  return { owner, flatId: flatId!, priya, sourceId };
}

// ── Renew ──

describe('POST /leases/:id/renew', () => {
  it('copies an ACTIVE lease into a draft starting the day after its term, audited', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const sourceId = await addLeaseWithRoster(
      flatId!,
      'ACTIVE',
      [coTenant(rahul), primary(priya)],
      { monthlyRentPaise: 2_500_000, noticePeriodDays: 45 },
    );
    await prisma.lease.update({
      where: { id: sourceId },
      data: { depositPaise: 5_000_000, terms: 'No pets.' },
    });
    const before = await prisma.lease.findUniqueOrThrow({ where: { id: sourceId } });

    const res = await renew(owner, sourceId);
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([]); // the source doesn't count as FLAT_OCCUPIED
    const renewal = res.body.lease;
    expect(renewal).toMatchObject({
      status: 'DRAFT',
      startDate: '2026-12-01',
      endDate: '2027-10-31', // 11 months, like the source
      moveOutDate: null,
      monthlyRentPaise: 2_500_000,
      depositPaise: 5_000_000,
      noticePeriodDays: 45,
      terms: 'No pets.',
      flat: { id: flatId },
      previousLeaseId: sourceId,
      previousLease: {
        id: sourceId,
        status: 'ACTIVE',
        startDate: '2026-01-01',
        moveOutDate: null,
        endReason: null,
      },
      renewedBy: null,
      // Activatable from 1 Nov 2026, the month the source's last day (30 Nov) falls in
      // (piece 28b). The tests run on the real clock, which is past that.
      activatableFrom: '2026-11-01',
      allowedActions: ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE'],
    });
    expect(renewal.id).not.toBe(sourceId);
    expect(rosterIds(renewal)).toEqual([
      { id: priya, role: 'PRIMARY' },
      { id: rahul, role: 'CO_TENANT' },
    ]);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_CREATED' } });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: renewal.id,
    });
    expect(audit.after).toEqual({
      flatId,
      status: 'DRAFT',
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      monthlyRentPaise: 2_500_000,
      depositPaise: 5_000_000,
      noticePeriodDays: 45,
      terms: 'No pets.',
      tenants: [
        { tenantId: priya, role: 'PRIMARY' },
        { tenantId: rahul, role: 'CO_TENANT' },
      ],
      previousLeaseId: sourceId,
    });

    // The source itself doesn't change, and now links to its renewal.
    const after = await prisma.lease.findUniqueOrThrow({ where: { id: sourceId } });
    expect(after).toEqual(before);
    const source = (await api(owner).get(`/leases/${sourceId}`)).body.lease;
    expect(source).toMatchObject({
      status: 'ACTIVE',
      renewedBy: { id: renewal.id, status: 'DRAFT', startDate: '2026-12-01' },
      activatableFrom: null,
      allowedActions: [
        'RECORD_NOTICE',
        'END',
        'RENEW',
        'CHANGE_DEPOSIT',
        'RAISE_CHARGE',
        'GENERATE_RENT',
      ],
    });
  });

  it('renews a lease under notice from the day after its move-out date', async () => {
    const { owner, sourceId } = await oneLease('NOTICE', { moveOutDate: '2026-08-15' });

    const res = await renew(owner, sourceId);
    expect(res.status).toBe(201);
    expect(res.body.lease).toMatchObject({
      startDate: '2026-08-16',
      endDate: '2027-07-15', // still 11 months
      previousLease: { id: sourceId, status: 'NOTICE' },
    });
  });

  it('keeps the number of days for a term that is not whole months', async () => {
    const { owner, sourceId } = await oneLease('ACTIVE', { endDate: '2026-11-20' });

    const res = await renew(owner, sourceId);
    expect(res.status).toBe(201);
    expect(res.body.lease).toMatchObject({ startDate: '2026-11-21', endDate: '2027-10-10' });
  });

  it('refuses a lease that is not ACTIVE or under notice, and an unknown one', async () => {
    const owner = await ownerToken();
    const flats = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const statuses: LeaseStatus[] = ['DRAFT', 'ENDED', 'CANCELLED'];
    for (const [i, status] of statuses.entries()) {
      const leaseId = await addLeaseWithRoster(flats[i]!, status, [primary(priya)]);
      const res = await renew(owner, leaseId);
      expect(res.status, status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'INVALID_STATUS',
        message: `This lease is ${status}. Only an ACTIVE lease or one under notice can be renewed.`,
      });
      expect(await renewalsOf(leaseId)).toEqual([]);
    }

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const res = await renew(owner, id);
      expect(res.status, id).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
  });

  it('allows one renewal at a time; a cancelled one makes room for a new one', async () => {
    const { owner, sourceId } = await oneLease('ACTIVE');
    const first = await renew(owner, sourceId);
    expect(first.status).toBe(201);

    const second = await renew(owner, sourceId);
    expect(second.status).toBe(409);
    expect(second.body.error).toEqual(ALREADY_RENEWED);

    const cancelled = await api(owner).post(`/leases/${first.body.lease.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    const third = await renew(owner, sourceId);
    expect(third.status).toBe(201);

    expect(await renewalsOf(sourceId)).toEqual([
      { id: first.body.lease.id, status: 'CANCELLED' },
      { id: third.body.lease.id, status: 'DRAFT' },
    ]);
    const source = (await api(owner).get(`/leases/${sourceId}`)).body.lease;
    expect(source.renewedBy).toEqual({
      id: third.body.lease.id,
      status: 'DRAFT',
      startDate: '2026-12-01',
    });
  });

  it('takes no body: none or {} is fine, any key is a 400', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const [a, b, c] = await Promise.all(
      [f1!, f2!, f3!].map((flatId) => addLeaseWithRoster(flatId, 'ACTIVE', [primary(priya)])),
    );

    const noBody = await request(app)
      .post(`/api/v1/leases/${a}/renew`)
      .set('Authorization', `Bearer ${owner}`);
    expect(noBody.status).toBe(201);
    expect((await renew(owner, b!, {})).status).toBe(201);

    const withRent = await renew(owner, c!, { monthlyRentPaise: 2_700_000 });
    expect(withRent.status).toBe(400);
    expect(withRent.body.error).toEqual({
      message: 'Validation failed',
      details: [
        {
          path: [],
          message:
            'Renew takes no body. Change the new draft with PATCH /leases/:id or PUT /leases/:id/tenants.',
        },
      ],
    });
    expect(await renewalsOf(c!)).toEqual([]);
  });

  it('edits a renewal draft like any draft, but it must start after the lease it renews', async () => {
    const { owner, flatId, priya, sourceId } = await oneLease('ACTIVE');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const renewalId = (await renew(owner, sourceId)).body.lease.id;

    const sameStart = await api(owner).patch(`/leases/${renewalId}`, { startDate: '2026-01-01' });
    expect(sameStart.status).toBe(400);
    expect(sameStart.body.error).toEqual({
      message: 'Validation failed',
      details: [
        {
          path: ['startDate'],
          message: 'A renewal must start after the start date of the lease it renews (2026-01-01)',
        },
      ],
    });

    // The day after is allowed; neither edit warns about the source's live lease.
    const nextDay = await api(owner).patch(`/leases/${renewalId}`, {
      startDate: '2026-01-02',
      monthlyRentPaise: 1_600_000,
    });
    expect(nextDay.status).toBe(200);
    expect(nextDay.body.warnings).toEqual([]);
    expect(nextDay.body.lease).toMatchObject({
      startDate: '2026-01-02',
      monthlyRentPaise: 1_600_000,
    });
    const put = await api(owner).put(`/leases/${renewalId}/tenants`, {
      primaryTenantId: priya,
      coTenantIds: [rahul],
    });
    expect(put.status).toBe(200);
    expect(put.body.warnings).toEqual([]);

    // A draft that isn't a renewal, on the same flat, still hears about the live lease.
    const other = await createLease(
      owner,
      leaseBody(flatId, rahul, { startDate: '2026-12-01', endDate: '2027-10-31' }),
    );
    expect(other.status).toBe(201);
    expect(other.body.warnings).toEqual([
      {
        code: 'FLAT_OCCUPIED',
        message:
          'Flat 101 already has a live lease (ACTIVE). This draft can be activated only after it ends.',
      },
    ]);
    const otherPatch = await api(owner).patch(`/leases/${other.body.lease.id}`, {
      startDate: '2026-01-01', // no renewal rule for a plain draft
    });
    expect(otherPatch.status).toBe(200);
    expect(otherPatch.body.warnings).toHaveLength(1);

    // The source ends by move-out and someone else's lease goes live: the old renewal draft
    // now hears about that lease, which isn't its own source.
    await prisma.lease.update({
      where: { id: sourceId },
      data: {
        status: 'ENDED',
        moveOutDate: new Date('2026-11-30T00:00:00.000Z'),
        endedAt: new Date('2026-11-30T00:00:00.000Z'),
        endReason: 'MOVED_OUT',
      },
    });
    await prisma.lease.update({ where: { id: other.body.lease.id }, data: { status: 'ACTIVE' } });
    const stale = await api(owner).patch(`/leases/${renewalId}`, { monthlyRentPaise: 1_700_000 });
    expect(stale.status).toBe(200);
    expect(stale.body.warnings).toEqual([
      {
        code: 'FLAT_OCCUPIED',
        message:
          'Flat 101 already has a live lease (ACTIVE). This draft can be activated only after it ends.',
      },
    ]);
  });

  it("gives the renewal its own roster: changing it leaves the source's alone", async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const sourceId = await addLeaseWithRoster(flatId!, 'ACTIVE', [primary(priya), coTenant(rahul)]);
    const renewalId = (await renew(owner, sourceId)).body.lease.id;

    // Rahul moves out: the renewal goes on without him.
    const put = await api(owner).put(`/leases/${renewalId}/tenants`, {
      primaryTenantId: priya,
      coTenantIds: [],
    });
    expect(put.status).toBe(200);
    expect(rosterIds(put.body.lease)).toEqual([{ id: priya, role: 'PRIMARY' }]);

    const source = (await api(owner).get(`/leases/${sourceId}`)).body.lease;
    expect(rosterIds(source)).toEqual([
      { id: priya, role: 'PRIMARY' },
      { id: rahul, role: 'CO_TENANT' },
    ]);
  });
});

// ── Races ──

describe('races', () => {
  it('R10: of two renews of one lease, the second waits, then finds the first draft', async () => {
    const { owner, sourceId } = await oneLease('ACTIVE');
    const locked = pauseAfter(leaseLockSpy, await realLeaseLock());

    const first = track(renew(owner, sourceId));
    await locked;
    const second = track(renew(owner, sourceId));
    await wait(200);
    expect(second.isDone()).toBe(false);

    const [a, b] = await Promise.all([first.promise, second.promise]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(409);
    // The check under the lock refused it, not the database's backstop (whose message
    // differs): without the lock both would pass the check and the index would catch it.
    expect(b.body.error).toEqual(ALREADY_RENEWED);
    expect(await renewalsOf(sourceId)).toEqual([{ id: a.body.lease.id, status: 'DRAFT' }]);
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_CREATED' } })).toBe(1);
  });

  it('R11: archiving a member while a renew holds the lease waits, then is blocked (no deadlock)', async () => {
    const { owner, priya, sourceId } = await oneLease('ACTIVE');
    const locked = pauseAfter(leaseLockSpy, await realLeaseLock());

    // The renew holds Priya FOR SHARE and the source FOR UPDATE; the archive wants Priya
    // FOR UPDATE, then her leases.
    const renewal = track(renew(owner, sourceId));
    await locked;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false);

    const [renewed, archived] = await Promise.all([renewal.promise, archive.promise]);
    // One assertion on both: if the Lease were locked before the Tenants, Postgres would
    // abort one of the two as a deadlock victim (a 500 on either side), and this fails.
    expect([renewed.status, archived.status]).toEqual([201, 409]);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    expect(tenant.archivedAt).toBeNull();
  });
});

// ── Access ──

describe('access', () => {
  it('needs an Owner token', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const path = `/api/v1/leases/${randomUUID()}/renew`;

    const anonymous = await request(app).post(path).send({});
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

    const asTenant = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${tenantToken}`)
      .send({});
    expect(asTenant.status).toBe(403);
    expect(asTenant.body.error.code).toBe('FORBIDDEN');
  });
});
