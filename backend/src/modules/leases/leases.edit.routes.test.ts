import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById, lockTenantsForShare } from '../../lib/tenantLocks.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import {
  addLeaseWithRoster,
  createLease,
  fieldError,
  flatsOnOneFloor,
  leaseBody,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// Piece 14: edit, re-roster and cancel draft leases, against the real app, test Postgres
// and test Redis.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real lock functions wrapped in vi.fn, so a race test can pause a request right after
// it has taken a lock.
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return {
    ...actual,
    lockTenantById: vi.fn(actual.lockTenantById),
    lockTenantsForShare: vi.fn(actual.lockTenantsForShare),
  };
});
vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const tenantByIdSpy = vi.mocked(lockTenantById);
const tenantsLockSpy = vi.mocked(lockTenantsForShare);
const leaseLockSpy = vi.mocked(lockLeaseForUpdate);

beforeEach(() => {
  fakeMailer.reset();
  tenantByIdSpy.mockClear();
  tenantsLockSpy.mockClear();
  leaseLockSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──

async function realLocks() {
  return {
    tenants: await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
      '../../lib/tenantLocks.js',
    ),
    leases: await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js'),
  };
}

// A DRAFT made through the API (rent 2,500,000, deposit 5,000,000, 2026-07-01 to 2027-05-31).
async function draft(
  owner: string,
  flatId: string,
  primaryTenantId: string,
  coTenantIds: string[] = [],
): Promise<string> {
  const res = await createLease(owner, leaseBody(flatId, primaryTenantId, { coTenantIds }));
  expect(res.status).toBe(201);
  return res.body.lease.id;
}

function patchLease(owner: string, leaseId: string, body: object) {
  return api(owner).patch(`/leases/${leaseId}`, body);
}

function putTenants(
  owner: string,
  leaseId: string,
  primaryTenantId: string,
  coTenantIds: string[],
) {
  return api(owner).put(`/leases/${leaseId}/tenants`, { primaryTenantId, coTenantIds });
}

// The roster as the audit row lists it: primary first, then by tenant id.
function auditRoster(primary: string, coTenants: string[]) {
  return [
    { tenantId: primary, role: 'PRIMARY' },
    ...[...coTenants].sort().map((tenantId) => ({ tenantId, role: 'CO_TENANT' })),
  ];
}

async function rosterOf(leaseId: string) {
  const rows = await prisma.leaseTenant.findMany({ where: { leaseId } });
  return rows
    .map(({ tenantId, role }) => ({ tenantId, role }))
    .sort((a, b) =>
      a.role !== b.role ? (a.role === 'PRIMARY' ? -1 : 1) : a.tenantId < b.tenantId ? -1 : 1,
    );
}

function updateAudits(leaseId: string) {
  return prisma.auditLog.findMany({
    where: { action: 'LEASE_UPDATED', entityId: leaseId },
    orderBy: { id: 'asc' },
  });
}

// ── PATCH ──

describe('PATCH /leases/:id', () => {
  it('edits a draft and audits only the fields that changed', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya);

    const res = await patchLease(owner, leaseId, {
      monthlyRentPaise: 2_600_000,
      endDate: '2027-06-30',
      depositPaise: 5_000_000, // the stored value: not a change
      terms: ' No pets. ',
    });
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.lease).toMatchObject({
      status: 'DRAFT',
      startDate: '2026-07-01',
      endDate: '2027-06-30',
      monthlyRentPaise: 2_600_000,
      depositPaise: 5_000_000,
      terms: 'No pets.',
      allowedActions: ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE'],
    });

    const cleared = await patchLease(owner, leaseId, { terms: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.lease.terms).toBeNull();

    const audits = await updateAudits(leaseId);
    expect(audits.map(({ before, after }) => ({ before, after }))).toEqual([
      {
        before: { endDate: '2027-05-31', monthlyRentPaise: 2_500_000, terms: null },
        after: { endDate: '2027-06-30', monthlyRentPaise: 2_600_000, terms: 'No pets.' },
      },
      { before: { terms: 'No pets.' }, after: { terms: null } },
    ]);
    expect(audits[0]).toMatchObject({ actorType: 'OWNER', entityType: 'LEASE' });
  });

  it('is strict: no empty body, no unknown keys, null only on terms', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya);

    const cases: object[] = [
      {},
      { flatId: randomUUID() }, // a lease's flat never changes
      { status: 'ACTIVE' },
      { primaryTenantId: priya },
      { monthlyRentPaise: null },
      { monthlyRentPaise: 0 },
      { startDate: '2026-02-30' },
      { noticePeriodDays: 366 },
    ];
    for (const body of cases) {
      const res = await patchLease(owner, leaseId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
    }
    // Both dates sent, the wrong way round: Zod's check, pointed at endDate.
    const both = await patchLease(owner, leaseId, {
      startDate: '2027-01-01',
      endDate: '2026-12-31',
    });
    expect(both.status).toBe(400);
    expect(both.body.error.details).toEqual([
      { path: ['endDate'], message: 'End date must be on or after the start date' },
    ]);
    expect(await updateAudits(leaseId)).toHaveLength(0);
  });

  it('checks a single date against the stored other date', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya); // 2026-07-01 to 2027-05-31

    const lateStart = await patchLease(owner, leaseId, { startDate: '2027-06-01' });
    expect(lateStart.status).toBe(400);
    // Exactly the Zod 400 shape: no code, details with path and message.
    expect(lateStart.body.error).toEqual({
      message: 'Validation failed',
      details: [
        {
          path: ['startDate'],
          message: 'Start date must be on or before the end date (2027-05-31)',
        },
      ],
    });

    const earlyEnd = await patchLease(owner, leaseId, { endDate: '2026-06-30' });
    expect(earlyEnd.status).toBe(400);
    expect(earlyEnd.body.error.details).toEqual([
      {
        path: ['endDate'],
        message: 'End date must be on or after the start date (2026-07-01)',
      },
    ]);

    const sameDay = await patchLease(owner, leaseId, { startDate: '2027-05-31' });
    expect(sameDay.status).toBe(200);
    expect(sameDay.body.lease).toMatchObject({ startDate: '2027-05-31', endDate: '2027-05-31' });
  });

  it('treats sending the stored values as a no-op: no write, no audit row', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya);
    const before = (await api(owner).get(`/leases/${leaseId}`)).body.lease;

    const res = await patchLease(owner, leaseId, {
      startDate: '2026-07-01',
      monthlyRentPaise: 2_500_000,
      noticePeriodDays: 30,
      terms: null,
    });
    expect(res.status).toBe(200);
    expect(res.body.lease.updatedAt).toBe(before.updatedAt);
    expect(await updateAudits(leaseId)).toHaveLength(0);
  });

  it('refuses a lease that is not a DRAFT, even an edit that changes nothing', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const member = [{ tenantId: priya, role: 'PRIMARY' as const }];
    const byStatus: [LeaseStatus, string][] = [
      ['ACTIVE', await addLeaseWithRoster(f1!, 'ACTIVE', member)],
      ['NOTICE', await addLeaseWithRoster(f2!, 'NOTICE', member)],
      ['ENDED', await addLeaseWithRoster(f3!, 'ENDED', member)],
    ];
    const cancelled = await draft(owner, f3!, priya);
    expect((await api(owner).post(`/leases/${cancelled}/cancel`, {})).status).toBe(200);
    byStatus.push(['CANCELLED', cancelled]);

    for (const [status, leaseId] of byStatus) {
      const stored = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
      // The stored rent: on a draft this would be a no-op; here it's still refused.
      const res = await patchLease(owner, leaseId, { monthlyRentPaise: stored.monthlyRentPaise });
      expect(res.status, status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'INVALID_STATUS',
        message: `This lease is ${status}. Only a DRAFT lease can be edited.`,
      });
      const changed = await patchLease(owner, leaseId, { monthlyRentPaise: 9_999_999 });
      expect(changed.status, status).toBe(409);
      const after = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
      expect(after.monthlyRentPaise).toBe(stored.monthlyRentPaise);
    }
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_UPDATED' } })).toBe(0);

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await patchLease(owner, id, { monthlyRentPaise: 1 });
      expect(missing.status, id).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
  });
});

// ── PUT roster ──

describe('PUT /leases/:id/tenants', () => {
  it('replaces the roster: removes, adds and swaps the primary', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');
    const vikram = await newTenant(owner, 'Vikram Das', 'vikram@example.com');
    const zara = await newTenant(owner, 'Zara Khan', 'zara@example.com');
    await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: zara, role: 'PRIMARY' }]);
    const leaseId = await draft(owner, flatId!, priya, [rahul, anita]);
    const key = { leaseId_tenantId: { leaseId, tenantId: priya } };
    const priyaAdded = (await prisma.leaseTenant.findUniqueOrThrow({ where: key })).addedAt;

    // Rahul becomes primary, Priya a co-tenant, Anita leaves, Vikram joins.
    const res = await putTenants(owner, leaseId, rahul, [priya, vikram]);
    expect(res.status).toBe(200);
    expect(
      res.body.lease.tenants.map((m: { name: string; role: string }) => [m.name, m.role]),
    ).toEqual([
      ['Rahul Verma', 'PRIMARY'],
      ['Priya Sharma', 'CO_TENANT'],
      ['Vikram Das', 'CO_TENANT'],
    ]);
    expect(res.body.lease.memberCount).toBe(3);
    expect(res.body.warnings).toEqual([
      {
        code: 'FLAT_OCCUPIED',
        message:
          'Flat 101 already has a live lease (ACTIVE). This draft can be activated only after it ends.',
      },
    ]);
    // A kept member keeps their row (and when they were added).
    expect((await prisma.leaseTenant.findUniqueOrThrow({ where: key })).addedAt).toEqual(
      priyaAdded,
    );

    const audits = await updateAudits(leaseId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'OWNER',
      entityType: 'LEASE',
      before: { tenants: auditRoster(priya, [rahul, anita]) },
      after: { tenants: auditRoster(rahul, [priya, vikram]) },
    });
  });

  it('rejects bad bodies with a path, and requires coTenantIds', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const leaseId = await draft(owner, flatId!, priya, [rahul]);

    const cases: [object, (string | number)[]][] = [
      [{ primaryTenantId: priya }, ['coTenantIds']], // no silent "remove everyone"
      [{ primaryTenantId: priya, coTenantIds: [priya] }, ['coTenantIds', 0]],
      [{ primaryTenantId: priya, coTenantIds: [rahul, rahul] }, ['coTenantIds', 1]],
      [
        { primaryTenantId: priya, coTenantIds: Array.from({ length: 10 }, () => randomUUID()) },
        ['coTenantIds'],
      ],
      [{ coTenantIds: [] }, ['primaryTenantId']],
    ];
    for (const [body, path] of cases) {
      const res = await api(owner).put(`/leases/${leaseId}/tenants`, body);
      expect(res.status, JSON.stringify(path)).toBe(400);
      expect(res.body.error.details.map((d: { path: unknown }) => d.path)).toContainEqual(path);
    }
    const unknownKey = await api(owner).put(`/leases/${leaseId}/tenants`, {
      primaryTenantId: priya,
      coTenantIds: [],
      flatId,
    });
    expect(unknownKey.status).toBe(400);
    expect(await rosterOf(leaseId)).toEqual(auditRoster(priya, [rahul]));
  });

  it('refuses an unknown or archived new member, pointing at that entry', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');
    expect((await api(owner).post(`/tenants/${rahul}/archive`, {})).status).toBe(200);
    const leaseId = await draft(owner, flatId!, priya, [anita]);

    const unknown = await putTenants(owner, leaseId, priya, [anita, randomUUID()]);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toEqual(
      fieldError('NOT_FOUND', 'Tenant not found', ['coTenantIds', 1]),
    );

    const archived = await putTenants(owner, leaseId, rahul, [priya]);
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual(
      fieldError('ARCHIVED', 'Rahul Verma is archived. Unarchive them first.', ['primaryTenantId']),
    );

    expect(await rosterOf(leaseId)).toEqual(auditRoster(priya, [anita]));
    expect(await updateAudits(leaseId)).toHaveLength(0);
  });

  it('treats the same roster as a no-op, and refuses a lease that is not a DRAFT', async () => {
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');
    const leaseId = await draft(owner, f1!, priya, [rahul, anita]);

    const same = await putTenants(owner, leaseId, priya, [anita, rahul]); // another order
    expect(same.status).toBe(200);
    expect(same.body.warnings).toEqual([]);
    expect(await updateAudits(leaseId)).toHaveLength(0);

    // The same roster on an ACTIVE lease: still refused, before any no-op check.
    const active = await addLeaseWithRoster(f2!, 'ACTIVE', [
      { tenantId: priya, role: 'PRIMARY' },
      { tenantId: rahul, role: 'CO_TENANT' },
    ]);
    const unchanged = await putTenants(owner, active, priya, [rahul]);
    expect(unchanged.status).toBe(409);
    expect(unchanged.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a DRAFT lease can be edited.',
    });
    // A non-draft reports its status, not a problem with a name in the body.
    const withUnknown = await putTenants(owner, active, priya, [randomUUID()]);
    expect(withUnknown.status).toBe(409);
    expect(withUnknown.body.error.code).toBe('INVALID_STATUS');
    expect(await rosterOf(active)).toEqual(auditRoster(priya, [rahul]));

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await putTenants(owner, id, priya, []);
      expect(missing.status, id).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
  });
});

// ── Cancel ──

describe('POST /leases/:id/cancel', () => {
  it('cancels a draft, keeps its roster, and stops it blocking archives', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya);
    // While it's a draft, it blocks archiving its tenant.
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(409);

    const res = await api(owner).post(`/leases/${leaseId}/cancel`, {});
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('warnings');
    const lease = res.body.lease;
    expect(lease).toMatchObject({ status: 'CANCELLED', allowedActions: [] });
    expect(lease.cancelledAt).toEqual(expect.any(String));
    expect(lease.tenants.map((m: { id: string }) => m.id)).toEqual([priya]);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_CANCELLED' } });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'DRAFT' },
      after: { status: 'CANCELLED', cancelledAt: lease.cancelledAt },
    });

    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);
    expect((await api(owner).post(`/flats/${flatId}/archive`, {})).status).toBe(200);
  });

  it('refuses a second cancel and any lease that is not a DRAFT', async () => {
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, f1!, priya);
    expect((await api(owner).post(`/leases/${leaseId}/cancel`, {})).status).toBe(200);

    const again = await api(owner).post(`/leases/${leaseId}/cancel`, {});
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is already cancelled.',
    });
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_CANCELLED' } })).toBe(1);

    const active = await addLeaseWithRoster(f2!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
    const res = await api(owner).post(`/leases/${active}/cancel`, {});
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a DRAFT lease can be cancelled.',
    });
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: active } })).status).toBe('ACTIVE');

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await api(owner).post(`/leases/${id}/cancel`, {});
      expect(missing.status, id).toBe(404);
    }
  });
});

// ── Allowed actions ──

describe('allowedActions', () => {
  it('lists what the Owner can do in each status', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const member = [{ tenantId: priya, role: 'PRIMARY' as const }];
    const cancelled = await draft(owner, f3!, priya);
    await api(owner).post(`/leases/${cancelled}/cancel`, {});

    const expected: [string, string[]][] = [
      [await draft(owner, f1!, priya), ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE']],
      [
        await addLeaseWithRoster(f1!, 'ACTIVE', member),
        ['RECORD_NOTICE', 'END', 'RENEW', 'CHANGE_DEPOSIT', 'RAISE_CHARGE', 'GENERATE_RENT'],
      ],
      [
        await addLeaseWithRoster(f2!, 'NOTICE', member),
        ['WITHDRAW_NOTICE', 'END', 'RENEW', 'CHANGE_DEPOSIT', 'RAISE_CHARGE', 'GENERATE_RENT'],
      ],
      [await addLeaseWithRoster(f3!, 'ENDED', member), ['RAISE_CHARGE', 'GENERATE_RENT']],
      [cancelled, []],
    ];
    for (const [leaseId, actions] of expected) {
      const res = await api(owner).get(`/leases/${leaseId}`);
      expect(res.body.lease.allowedActions, res.body.lease.status).toEqual(actions);
    }
  });
});

// ── Races ──

describe('races', () => {
  it('R4: a roster change waits for a member being archived, then succeeds (no deadlock)', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const leaseId = await draft(owner, flatId!, priya);
    const locked = pauseAfter(tenantByIdSpy, (await realLocks()).tenants.lockTenantById);

    // The archive holds Priya and will then want this lease. The PUT keeps Priya.
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await locked;
    const put = track(putTenants(owner, leaseId, priya, [rahul]));
    await wait(200);
    expect(put.isDone()).toBe(false);

    const [archived, replaced] = await Promise.all([archive.promise, put.promise]);
    // One assertion on both: if the Lease were locked before the Tenants, Postgres would
    // abort one of the two as a deadlock victim (a 500 on either side), and this fails.
    expect([archived.status, replaced.status]).toEqual([409, 200]);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED');
    expect(await rosterOf(leaseId)).toEqual(auditRoster(priya, [rahul]));
  });

  it('R5: archiving a tenant being added waits for the roster change, then is blocked', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const leaseId = await draft(owner, flatId!, priya);
    const locked = pauseAfter(tenantsLockSpy, (await realLocks()).tenants.lockTenantsForShare);

    const put = track(putTenants(owner, leaseId, priya, [rahul]));
    await locked;
    const archive = track(api(owner).post(`/tenants/${rahul}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false);

    expect((await put.promise).status).toBe(200);
    const res = await archive.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ARCHIVE_BLOCKED');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: rahul } });
    expect(tenant.archivedAt).toBeNull();
  });

  it('R6: an edit waits for a cancel, then is refused', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await draft(owner, flatId!, priya);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).leases.lockLeaseForUpdate);

    const cancel = track(api(owner).post(`/leases/${leaseId}/cancel`, {}));
    await locked;
    const patch = track(patchLease(owner, leaseId, { monthlyRentPaise: 2_600_000 }));
    await wait(200);
    expect(patch.isDone()).toBe(false);

    expect((await cancel.promise).status).toBe(200);
    const res = await patch.promise;
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is CANCELLED. Only a DRAFT lease can be edited.',
    });
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    expect(lease.monthlyRentPaise).toBe(2_500_000);
  });

  it('R7: a second roster change diffs against the first one, read under the lock', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');
    const vikram = await newTenant(owner, 'Vikram Das', 'vikram@example.com');
    const leaseId = await draft(owner, flatId!, priya, [rahul]);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).leases.lockLeaseForUpdate);

    const first = track(putTenants(owner, leaseId, priya, [anita]));
    await locked;
    const second = track(putTenants(owner, leaseId, priya, [vikram]));
    await wait(200);
    expect(second.isDone()).toBe(false);

    expect((await first.promise).status).toBe(200);
    expect((await second.promise).status).toBe(200);
    expect(await rosterOf(leaseId)).toEqual(auditRoster(priya, [vikram]));
    const audits = await updateAudits(leaseId);
    expect(audits.map(({ before, after }) => ({ before, after }))).toEqual([
      {
        before: { tenants: auditRoster(priya, [rahul]) },
        after: { tenants: auditRoster(priya, [anita]) },
      },
      {
        before: { tenants: auditRoster(priya, [anita]) },
        after: { tenants: auditRoster(priya, [vikram]) },
      },
    ]);
  });
});

// ── Access ──

describe('access', () => {
  it('needs an Owner token on all three routes', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const id = randomUUID();
    const routes: ['patch' | 'put' | 'post', string][] = [
      ['patch', `/leases/${id}`],
      ['put', `/leases/${id}/tenants`],
      ['post', `/leases/${id}/cancel`],
    ];
    for (const [method, path] of routes) {
      const anonymous = await request(app)[method](`/api/v1${path}`).send({});
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

      const asTenant = await request(app)
        [method](`/api/v1${path}`)
        .set('Authorization', `Bearer ${tenantToken}`)
        .send({});
      expect(asTenant.status, `${method} ${path}`).toBe(403);
      expect(asTenant.body.error.code).toBe('FORBIDDEN');
    }
  });
});
