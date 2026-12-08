import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare, lockTenantsForShare } from '../../lib/tenantLocks.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { lockFlatForShare } from '../property/property.locks.js';

// Piece 13: create and read draft leases, against the real app, test Postgres and Redis db 1.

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
    lockTenantsForShare: vi.fn(actual.lockTenantsForShare),
    lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare),
  };
});
vi.mock('../property/property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../property/property.locks.js')>();
  return { ...actual, lockFlatForShare: vi.fn(actual.lockFlatForShare) };
});
const tenantsLockSpy = vi.mocked(lockTenantsForShare);
const leasesOfTenantSpy = vi.mocked(lockLeasesOfTenantForShare);
const flatLockSpy = vi.mocked(lockFlatForShare);

beforeEach(() => {
  fakeMailer.reset();
  tenantsLockSpy.mockClear();
  leasesOfTenantSpy.mockClear();
  flatLockSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──

async function newTenant(owner: string, name: string, email: string): Promise<string> {
  const res = await api(owner).post('/tenants', { name, email, sendInvite: false });
  expect(res.status).toBe(201);
  return res.body.tenant.id;
}

// A valid body; `extra` overrides or adds fields.
function leaseBody(flatId: string, primaryTenantId: string, extra: object = {}) {
  return {
    flatId,
    primaryTenantId,
    startDate: '2026-07-01',
    endDate: '2027-05-31',
    monthlyRentPaise: 2_500_000,
    depositPaise: 5_000_000,
    ...extra,
  };
}

function createLease(owner: string, body: object) {
  return api(owner).post('/leases', body);
}

// The error body for a refusal about one request field.
function fieldError(code: string, message: string, path: (string | number)[]) {
  return { code, message, details: [{ path, message }] };
}

function track<T>(req: PromiseLike<T>) {
  let done = false;
  const promise = Promise.resolve(req).then((value) => {
    done = true;
    return value;
  });
  return { promise, isDone: () => done };
}

// Pauses the next call of `spy` for `ms` right after the real lock has been taken.
function pauseAfter<A extends unknown[], R>(
  spy: { mockImplementationOnce: (fn: (...args: A) => Promise<R>) => unknown },
  real: (...args: A) => Promise<R>,
  ms = 500,
): Promise<void> {
  let reached!: () => void;
  const locked = new Promise<void>((resolve) => (reached = resolve));
  spy.mockImplementationOnce(async (...args: A) => {
    const result = await real(...args);
    reached();
    await wait(ms);
    return result;
  });
  return locked;
}

async function realLocks() {
  return {
    tenants: await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
      '../../lib/tenantLocks.js',
    ),
    property: await vi.importActual<typeof import('../property/property.locks.js')>(
      '../property/property.locks.js',
    ),
  };
}

// ── Create ──

describe('POST /leases', () => {
  it('creates a DRAFT with its roster, audited', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');

    const res = await createLease(
      owner,
      leaseBody(flatId!, priya, {
        coTenantIds: [rahul],
        noticePeriodDays: 60,
        terms: ' No pets. ',
      }),
    );
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([]);
    const lease = res.body.lease;
    expect(lease).toMatchObject({
      status: 'DRAFT',
      startDate: '2026-07-01',
      endDate: '2027-05-31',
      moveOutDate: null,
      monthlyRentPaise: 2_500_000,
      depositPaise: 5_000_000,
      noticePeriodDays: 60,
      terms: 'No pets.',
      flat: { id: flatId, number: '101' },
      floor: { number: 1, label: null },
      building: { name: 'Sunrise Apartments' },
      memberCount: 2,
      previousLeaseId: null,
      previousLease: null,
      renewedBy: null,
      activatedAt: null,
    });
    expect(lease.tenants.map((m: { name: string; role: string }) => [m.name, m.role])).toEqual([
      ['Priya Sharma', 'PRIMARY'],
      ['Rahul Verma', 'CO_TENANT'],
    ]);

    // Stored as the same calendar days (DATE columns), whatever the server's time zone.
    const row = await prisma.$queryRaw<{ start: string; end: string }[]>`
      SELECT "startDate"::text AS start, "endDate"::text AS end FROM "Lease" WHERE id = ${lease.id}::uuid`;
    expect(row[0]).toEqual({ start: '2026-07-01', end: '2027-05-31' });

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_CREATED' } });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: lease.id,
      before: null,
      after: {
        flatId,
        status: 'DRAFT',
        startDate: '2026-07-01',
        endDate: '2027-05-31',
        monthlyRentPaise: 2_500_000,
        depositPaise: 5_000_000,
        noticePeriodDays: 60,
        terms: 'No pets.',
        tenants: [
          { tenantId: priya, role: 'PRIMARY' },
          { tenantId: rahul, role: 'CO_TENANT' },
        ],
      },
    });
    expect(['127.0.0.1', '::1']).toContain(audit.ip);
  });

  it('rejects bad bodies with a path on each problem', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const base = leaseBody(flatId!, priya);
    // Partial<T>: every field optional, so `delete` is allowed (it is refused on a required one).
    const noRent: Partial<typeof base> = { ...base };
    delete noRent.monthlyRentPaise;
    const noDeposit: Partial<typeof base> = { ...base };
    delete noDeposit.depositPaise;
    const tenIds = Array.from({ length: 10 }, () => randomUUID());

    const cases: [object, (string | number)[]][] = [
      [{ ...base, startDate: '2026-02-30' }, ['startDate']], // no such day
      [{ ...base, startDate: '2027-02-29' }, ['startDate']], // not a leap year
      [{ ...base, startDate: '2026-7-1' }, ['startDate']],
      [{ ...base, startDate: '2026-07-01T10:00:00Z' }, ['startDate']],
      [{ ...base, startDate: '1999-12-31' }, ['startDate']],
      [{ ...base, endDate: '2026-06-30' }, ['endDate']], // before the start
      [{ ...base, monthlyRentPaise: 0 }, ['monthlyRentPaise']],
      [noRent, ['monthlyRentPaise']],
      [{ ...base, depositPaise: -1 }, ['depositPaise']],
      [noDeposit, ['depositPaise']],
      [{ ...base, noticePeriodDays: 366 }, ['noticePeriodDays']],
      [{ ...base, coTenantIds: [priya] }, ['coTenantIds', 0]], // the primary again
      [{ ...base, coTenantIds: [rahul, rahul] }, ['coTenantIds', 1]],
      [{ ...base, coTenantIds: [rahul, rahul.toUpperCase()] }, ['coTenantIds', 1]],
      [{ ...base, coTenantIds: tenIds }, ['coTenantIds']], // 11 people
      [{ ...base, flatId: 'not-a-uuid' }, ['flatId']],
    ];
    for (const [body, path] of cases) {
      const res = await createLease(owner, body);
      const label = JSON.stringify(path);
      expect(res.status, label).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
      // Every detail is exactly { path, message }, the same shape as service errors.
      for (const detail of res.body.error.details) {
        expect(Object.keys(detail).sort(), label).toEqual(['message', 'path']);
      }
      expect(
        res.body.error.details.map((d: { path: unknown }) => d.path),
        label,
      ).toContainEqual(path);
    }
    expect(await prisma.lease.count()).toBe(0);

    // Valid edge cases: a leap day, start = end, upper-case ids, unknown keys stripped.
    const ok = await createLease(owner, {
      ...base,
      primaryTenantId: priya.toUpperCase(),
      startDate: '2028-02-29',
      endDate: '2028-02-29',
      depositPaise: 0,
      nonsense: true,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.lease).toMatchObject({ startDate: '2028-02-29', endDate: '2028-02-29' });
    expect(ok.body.lease).not.toHaveProperty('nonsense');
  });

  it('refuses an unknown or archived flat, pointing at flatId', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');

    const unknown = await createLease(owner, leaseBody(randomUUID(), priya));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toEqual(fieldError('NOT_FOUND', 'Flat not found', ['flatId']));

    expect((await api(owner).post(`/flats/${flatId}/archive`, {})).status).toBe(200);
    const archived = await createLease(owner, leaseBody(flatId!, priya));
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual(
      fieldError('ARCHIVED', 'Flat 101 is archived. Unarchive it first.', ['flatId']),
    );
    expect(await prisma.lease.count()).toBe(0);
  });

  it('refuses an unknown or archived tenant, pointing at that roster entry', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    expect((await api(owner).post(`/tenants/${rahul}/archive`, {})).status).toBe(200);
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');

    const unknown = await createLease(
      owner,
      leaseBody(flatId!, priya, { coTenantIds: [anita, randomUUID()] }),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toEqual(
      fieldError('NOT_FOUND', 'Tenant not found', ['coTenantIds', 1]),
    );

    const archived = await createLease(owner, leaseBody(flatId!, priya, { coTenantIds: [rahul] }));
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual(
      fieldError('ARCHIVED', 'Rahul Verma is archived. Unarchive them first.', ['coTenantIds', 0]),
    );

    // The Owner's own user id has no Tenant row.
    const ownerAsTenant = await createLease(owner, leaseBody(flatId!, ownerUser.id));
    expect(ownerAsTenant.status).toBe(404);
    expect(ownerAsTenant.body.error.details).toEqual([
      { path: ['primaryTenantId'], message: 'Tenant not found' },
    ]);

    expect(await prisma.lease.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_CREATED' } })).toBe(0);
  });

  it('warns when the flat already has a live lease, but still creates the draft', async () => {
    const owner = await ownerToken();
    const [busy, quiet] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    await addLeaseWithRoster(busy!, 'NOTICE', [{ tenantId: rahul, role: 'PRIMARY' }]);
    await addLeaseWithRoster(quiet!, 'DRAFT', [{ tenantId: rahul, role: 'PRIMARY' }]);
    await addLeaseWithRoster(quiet!, 'ENDED', [{ tenantId: rahul, role: 'PRIMARY' }]);

    const occupied = await createLease(owner, leaseBody(busy!, priya));
    expect(occupied.status).toBe(201);
    expect(occupied.body.warnings).toEqual([
      {
        code: 'FLAT_OCCUPIED',
        message:
          'Flat 101 already has a live lease (NOTICE). This draft can be activated only after it ends.',
      },
    ]);

    // Drafts and ended leases don't make a flat occupied; a second draft is fine.
    const second = await createLease(owner, leaseBody(quiet!, priya));
    expect(second.status).toBe(201);
    expect(second.body.warnings).toEqual([]);
  });

  it('allows a tenant whose login is disabled, and shows it on the roster', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    expect((await api(owner).post(`/tenants/${priya}/disable-login`, {})).status).toBe(200);

    const res = await createLease(owner, leaseBody(flatId!, priya));
    expect(res.status).toBe(201);
    expect(res.body.lease.tenants).toEqual([
      expect.objectContaining({ id: priya, accountStatus: 'DISABLED', archived: false }),
    ]);
  });
});

// ── Read ──

describe('GET /leases', () => {
  it('lists oldest first with a cursor, each row ready to display', async () => {
    const owner = await ownerToken();
    const [f101, f102, f103] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const ids: string[] = [];
    for (const flatId of [f101!, f102!, f103!]) {
      const res = await createLease(owner, leaseBody(flatId, priya, { coTenantIds: [rahul] }));
      ids.push(res.body.lease.id);
    }

    const first = await api(owner).get('/leases?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual(ids.slice(0, 2));
    const second = await api(owner).get(`/leases?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.items.map((item: { id: string }) => item.id)).toEqual([ids[2]]);
    expect(second.body.nextCursor).toBeNull();

    expect(first.body.items[0]).toEqual({
      id: ids[0],
      status: 'DRAFT',
      startDate: '2026-07-01',
      endDate: '2027-05-31',
      moveOutDate: null,
      monthlyRentPaise: 2_500_000,
      depositPaise: 5_000_000,
      flat: { id: f101, number: '101' },
      floor: { id: expect.any(String), number: 1, label: null },
      building: { id: expect.any(String), name: 'Sunrise Apartments' },
      tenants: [
        { id: priya, name: 'Priya Sharma', role: 'PRIMARY' },
        { id: rahul, name: 'Rahul Verma', role: 'CO_TENANT' },
      ],
      memberCount: 2,
      previousLeaseId: null,
      createdAt: expect.any(String),
    });
    expect(JSON.stringify(first.body)).not.toMatch(/passwordHash|tokenHash|email/);
  });

  it('filters by status, flat and any roster member, together with the cursor', async () => {
    const owner = await ownerToken();
    const [f101, f102] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const anita = await newTenant(owner, 'Anita Rao', 'anita@example.com');
    const a = (await createLease(owner, leaseBody(f101!, priya, { coTenantIds: [rahul] }))).body
      .lease.id;
    const b = (await createLease(owner, leaseBody(f102!, anita, { coTenantIds: [rahul] }))).body
      .lease.id;
    const c = await addLeaseWithRoster(f102!, 'ENDED', [{ tenantId: priya, role: 'PRIMARY' }]);

    const ids = async (query: string) =>
      (await api(owner).get(`/leases?${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await ids('status=DRAFT')).toEqual([a, b]);
    expect(await ids('status=ENDED')).toEqual([c]);
    expect(await ids(`flatId=${f102}`)).toEqual([b, c]);
    expect(await ids(`tenantId=${rahul}`)).toEqual([a, b]); // a co-tenant on both
    expect(await ids(`tenantId=${priya}`)).toEqual([a, c]);
    expect(await ids(`tenantId=${rahul}&limit=1&cursor=${a}`)).toEqual([b]);
    expect(await ids(`flatId=${randomUUID()}`)).toEqual([]);
    expect((await api(owner).get('/leases?status=BOGUS')).status).toBe(400);
  });
});

describe('GET /leases/:id', () => {
  it('shows the roster primary first, then by name, then by id; 404 otherwise', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const zara = await newTenant(owner, 'Zara Khan', 'zara@example.com');
    const bala = await newTenant(owner, 'bala Iyer', 'bala@example.com');
    const asha = await newTenant(owner, 'Asha Menon', 'asha@example.com');
    const chitraOne = await newTenant(owner, 'Chitra', 'chitra1@example.com');
    const chitraTwo = await newTenant(owner, 'Chitra', 'chitra2@example.com');
    const created = await createLease(
      owner,
      leaseBody(flatId!, zara, { coTenantIds: [chitraTwo, bala, chitraOne, asha] }),
    );

    const res = await api(owner).get(`/leases/${created.body.lease.id}`);
    expect(res.status).toBe(200);
    const [lowChitra, highChitra] = [chitraOne, chitraTwo].sort();
    expect(res.body.lease.tenants.map((m: { id: string }) => m.id)).toEqual([
      zara, // primary, though last by name
      asha,
      bala, // ignoring case: "bala" sorts between "Asha" and "Chitra"
      lowChitra,
      highChitra, // same name: by id
    ]);
    expect(res.body.lease.tenants[0]).toEqual({
      id: zara,
      name: 'Zara Khan',
      role: 'PRIMARY',
      email: 'zara@example.com',
      phone: null,
      accountStatus: 'NO_INVITE',
      archived: false,
    });

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await api(owner).get(`/leases/${id}`);
      expect(missing.status, id).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
  });
});

// ── Races ──

describe('races', () => {
  it('R1: a tenant archive waits for a lease being created, then is blocked by it', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const locked = pauseAfter(tenantsLockSpy, (await realLocks()).tenants.lockTenantsForShare);

    const create = track(createLease(owner, leaseBody(flatId!, priya)));
    await locked;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false);

    expect((await create.promise).status).toBe(201);
    const res = await archive.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ARCHIVE_BLOCKED');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    expect(tenant.archivedAt).toBeNull();
  });

  it('R2: a lease creation waits for a tenant archive, then is refused', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const locked = pauseAfter(
      leasesOfTenantSpy,
      (await realLocks()).tenants.lockLeasesOfTenantForShare,
    );

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await locked;
    const create = track(createLease(owner, leaseBody(flatId!, priya)));
    await wait(200);
    expect(create.isDone()).toBe(false);

    expect((await archive.promise).status).toBe(200);
    const res = await create.promise;
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual(
      fieldError('ARCHIVED', 'Priya Sharma is archived. Unarchive them first.', [
        'primaryTenantId',
      ]),
    );
    expect(await prisma.lease.count()).toBe(0);
  });

  it('R3: a flat archive waits for a lease being created, then is blocked by it', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const locked = pauseAfter(flatLockSpy, (await realLocks()).property.lockFlatForShare);

    const create = track(createLease(owner, leaseBody(flatId!, priya)));
    await locked;
    const archive = track(api(owner).post(`/flats/${flatId}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false);

    expect((await create.promise).status).toBe(201);
    const res = await archive.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ARCHIVE_BLOCKED');
    const flat = await prisma.flat.findUniqueOrThrow({ where: { id: flatId! } });
    expect(flat.archivedAt).toBeNull();
  });
});

// ── Access ──

describe('access', () => {
  it('needs an Owner token on all three routes', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const routes: ['get' | 'post', string][] = [
      ['get', '/leases'],
      ['post', '/leases'],
      ['get', `/leases/${randomUUID()}`],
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
