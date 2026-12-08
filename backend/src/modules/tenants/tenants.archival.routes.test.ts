import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DepositStatus,
  InvoiceStatus,
  LeaseStatus,
  LeaseTenantRole,
} from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { lockLeasesOfTenantForShare } from '../../lib/tenantLocks.js';
import { ALLOWED_ORIGIN, createUser, getRefreshCookie, postLogin } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import {
  api,
  newBuilding,
  newFlat,
  newFloor,
  ownerToken,
  wait,
} from '../../test/propertyHelpers.js';
import { invitedTenant, postAccept } from '../../test/tenantHelpers.js';
import { sessionStore } from '../auth/session.store.js';

// Piece 12: tenant archive and unarchive, against the real app, test Postgres and Redis db 1.
// Leases, invoices and deposits are inserted directly (their endpoints come in Phase 3).

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real lease lock wrapped in vi.fn, so a race test can pause an archive right after it
// has taken its locks (the Tenant row, then the tenant's leases) and before its guard.
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare) };
});
const leaseLockSpy = vi.mocked(lockLeasesOfTenantForShare);

const PASSWORD = 'a brand new passphrase';

beforeEach(() => {
  fakeMailer.reset();
  leaseLockSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Setup helpers ──

async function newTenant(owner: string, email: string): Promise<{ id: string; userId: string }> {
  const res = await api(owner).post('/tenants', { name: 'Priya Sharma', email, sendInvite: false });
  expect(res.status).toBe(201);
  return res.body.tenant;
}

// Invited and accepted: has a password and one live session (the cookie).
async function activeTenant(owner: string, email = 'priya@example.com') {
  const tenant = await invitedTenant(owner, email);
  const res = await postAccept({ token: tenant.token, password: PASSWORD });
  expect(res.status).toBe(200);
  return { ...tenant, cookie: getRefreshCookie(res).value };
}

// Sunrise Apartments, floor 1, flats 101, 102, ... Returns the flat ids in that order.
async function flats(owner: string, count: number): Promise<string[]> {
  const buildingId = await newBuilding(owner);
  const floorId = await newFloor(owner, buildingId, { number: 1 });
  const ids: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    ids.push(await newFlat(owner, floorId, { number: String(100 + i) }));
  }
  return ids;
}

async function addLease(
  flatId: string,
  status: LeaseStatus,
  members: { tenantId: string; role: LeaseTenantRole }[],
): Promise<string> {
  const lease = await prisma.lease.create({
    data: {
      flatId,
      status,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-11-30'),
      monthlyRentPaise: 1_500_000,
      tenants: { create: members },
    },
  });
  return lease.id;
}

function invoiceNumber(n: number): string {
  return `INV-2026-${String(n).padStart(6, '0')}`;
}

// Invoice_money: paidPaise between 0 and totalPaise.
async function addInvoice(leaseId: string, status: InvoiceStatus, n: number): Promise<string> {
  const paid = { ISSUED: 0, PARTIALLY_PAID: 40_000, PAID: 100_000, VOID: 0 }[status];
  const invoice = await prisma.invoice.create({
    data: {
      number: invoiceNumber(n),
      leaseId,
      type: 'CHARGE',
      status,
      totalPaise: 100_000,
      paidPaise: paid,
      issueDate: new Date('2026-06-01'),
      dueDate: new Date('2026-06-05'),
      voidedAt: status === 'VOID' ? new Date() : null,
    },
  });
  return invoice.id;
}

async function addDeposit(leaseId: string, status: DepositStatus): Promise<string> {
  const deposit = await prisma.deposit.create({ data: { leaseId, status } });
  return deposit.id;
}

function archive(owner: string, id: string) {
  return api(owner).post(`/tenants/${id}/archive`, {});
}

function refresh(cookie: string) {
  return request(app)
    .post('/api/v1/auth/refresh')
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', `rf_rt=${cookie}`);
}

function families(userId: string): Promise<string[]> {
  return redis.smembers(`auth:user:${userId}:fams`);
}

function audits(action: 'ENTITY_ARCHIVED' | 'ENTITY_UNARCHIVED' | 'TENANT_LOGIN_DISABLED') {
  return prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });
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

// Pauses the next archive for `ms` right after it has locked the tenant and their leases.
function pauseArchiveAfterLocks(ms = 500): Promise<void> {
  let reached!: () => void;
  const locked = new Promise<void>((resolve) => (reached = resolve));
  leaseLockSpy.mockImplementationOnce(async (tx, tenantId) => {
    const real = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
      '../../lib/tenantLocks.js',
    );
    await real.lockLeasesOfTenantForShare(tx, tenantId);
    reached();
    await wait(ms);
  });
  return locked;
}

// ── Archive ──

describe('POST /tenants/:id/archive', () => {
  it('archives an active tenant: login off, sessions ended, two audit rows', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });

    const res = await archive(owner, tenant.tenantId);
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(true);
    expect(res.body.tenant).toMatchObject({
      archivedAt: expect.any(String),
      loginEnabled: false,
      accountStatus: 'DISABLED',
    });

    expect(await families(tenant.userId)).toEqual([]);
    expect((await refresh(tenant.cookie)).status).toBe(401);
    expect((await postLogin({ email: tenant.email, password: PASSWORD })).status).toBe(403);

    const base = {
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'TENANT',
      entityId: tenant.tenantId,
    };
    const [archived] = await audits('ENTITY_ARCHIVED');
    expect(archived).toMatchObject({
      ...base,
      before: { archivedAt: null },
      after: { archivedAt: res.body.tenant.archivedAt, expiredInvites: 0 },
    });
    expect(['127.0.0.1', '::1']).toContain(archived?.ip);
    expect(await audits('TENANT_LOGIN_DISABLED')).toEqual([
      expect.objectContaining({
        ...base,
        before: { loginEnabled: true },
        after: { loginEnabled: false, cause: 'ARCHIVED' },
      }),
    ]);

    const list = await api(owner).get('/tenants');
    expect(list.body.items).toEqual([]);
  });

  it('expires the invite of a tenant who never accepted', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);

    const res = await archive(owner, tenant.tenantId);
    expect(res.status).toBe(200);
    expect(res.body.tenant.invite).toBeNull();
    const [archived] = await audits('ENTITY_ARCHIVED');
    expect(archived?.after).toMatchObject({ expiredInvites: 1 });

    const accept = await postAccept({ token: tenant.token, password: PASSWORD });
    expect(accept.status).toBe(400);
    expect(accept.body.error.code).toBe('INVALID_INVITE');
  });

  it('archives a disabled tenant with one audit row, still ending leftover sessions', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    // A disable whose revoke failed leaves the session behind.
    vi.spyOn(sessionStore, 'revokeAllSessions').mockRejectedValueOnce(new Error('Redis down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {});
    expect(await families(tenant.userId)).toHaveLength(1);
    const disableRows = (await audits('TENANT_LOGIN_DISABLED')).length;

    const res = await archive(owner, tenant.tenantId);
    expect(res.status).toBe(200);
    expect(res.body.tenant.loginEnabled).toBe(false);
    expect(await audits('ENTITY_ARCHIVED')).toHaveLength(1);
    expect(await audits('TENANT_LOGIN_DISABLED')).toHaveLength(disableRows); // no second one
    expect(await families(tenant.userId)).toEqual([]);
  });

  it('refuses a repeat archive, an unarchive of a live tenant, and unknown ids', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');

    const live = await api(owner).post(`/tenants/${id}/unarchive`, {});
    expect(live.status).toBe(409);
    expect(live.body.error).toEqual({
      code: 'NOT_ARCHIVED',
      message: "This tenant isn't archived.",
    });

    expect((await archive(owner, id)).status).toBe(200);
    const again = await archive(owner, id);
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'This tenant is already archived.',
    });
    // Only the real archive (and the login-off row it wrote); the refusals added none.
    expect(await prisma.auditLog.count()).toBe(2);
    expect(await audits('ENTITY_ARCHIVED')).toHaveLength(1);

    for (const missing of [randomUUID(), 'not-a-uuid']) {
      for (const action of ['archive', 'unarchive']) {
        const res = await api(owner).post(`/tenants/${missing}/${action}`, {});
        expect(res.status, `${action} ${missing}`).toBe(404);
        expect(res.body.error.message).toBe('Tenant not found');
      }
    }
  });

  it('two archives at once: one wins, the other gets 409', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');

    const results = await Promise.all([archive(owner, id), archive(owner, id)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await audits('ENTITY_ARCHIVED')).toHaveLength(1);
  });

  it('still archives (200, sessionsRevoked false) when Redis fails after the commit', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const family = 'f'.repeat(40);
    vi.spyOn(sessionStore, 'revokeAllSessions').mockRejectedValueOnce(
      new Error(`Connection lost while deleting auth:fam:${family}`),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await archive(owner, tenant.tenantId);
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(false);
    expect(res.body.tenant).toMatchObject({ archivedAt: expect.any(String), loginEnabled: false });
    expect(await audits('ENTITY_ARCHIVED')).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('Revoking sessions after archiving failed', {
      tenantId: tenant.tenantId,
      error: 'Error: Connection lost while deleting auth:fam:[redacted]',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(family);

    // The session survived, but refresh re-reads loginEnabled.
    expect((await refresh(tenant.cookie)).status).toBe(401);
  });
});

// ── The guard ──

describe('the archive guard', () => {
  it('blocks on ACTIVE, NOTICE and DRAFT leases, as primary or co-tenant, changing nothing', async () => {
    const owner = await ownerToken();
    const tenant = { tenantId: (await newTenant(owner, 'priya@example.com')).id };
    const other = await newTenant(owner, 'rahul@example.com');
    const [f101, f102, f103] = await flats(owner, 3);
    await addLease(f101!, 'ACTIVE', [{ tenantId: tenant.tenantId, role: 'PRIMARY' }]);
    await addLease(f102!, 'NOTICE', [
      { tenantId: other.id, role: 'PRIMARY' },
      { tenantId: tenant.tenantId, role: 'CO_TENANT' },
    ]);
    await addLease(f103!, 'DRAFT', [{ tenantId: tenant.tenantId, role: 'PRIMARY' }]);

    const res = await archive(owner, tenant.tenantId);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have open leases: " +
        'flat 101 (floor 1, Sunrise Apartments, ACTIVE), ' +
        'flat 102 (floor 1, Sunrise Apartments, NOTICE), ' +
        'flat 103 (floor 1, Sunrise Apartments, DRAFT). First end or cancel the leases.',
    });
  });

  it('a refused archive changes nothing and ends no session', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const [f101] = await flats(owner, 1);
    await addLease(f101!, 'ACTIVE', [{ tenantId: tenant.tenantId, role: 'PRIMARY' }]);

    expect((await archive(owner, tenant.tenantId)).status).toBe(409);
    const row = await prisma.tenant.findUniqueOrThrow({
      where: { id: tenant.tenantId },
      include: { user: true },
    });
    expect(row.archivedAt).toBeNull();
    expect(row.user.loginEnabled).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: { not: 'TENANT_INVITED' } } })).toBe(0);
    // The guard decides before anything ends their access.
    expect((await refresh(tenant.cookie)).status).toBe(200);
  });

  it('ignores ENDED and CANCELLED leases, and leases this tenant is not on', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');
    const other = await newTenant(owner, 'rahul@example.com');
    const [f101, f102] = await flats(owner, 2);
    await addLease(f101!, 'ENDED', [{ tenantId: id, role: 'PRIMARY' }]);
    await addLease(f101!, 'CANCELLED', [{ tenantId: id, role: 'PRIMARY' }]);
    await addLease(f102!, 'ACTIVE', [{ tenantId: other.id, role: 'PRIMARY' }]);

    expect((await archive(owner, id)).status).toBe(200);
  });

  it('blocks on unpaid invoices of any lease they were on, a roommate`s shared ones too', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');
    const other = await newTenant(owner, 'rahul@example.com');
    const [f101, f102] = await flats(owner, 2);
    // Joint liability: Priya was a co-tenant on Rahul's lease, so its invoices are hers too.
    const shared = await addLease(f101!, 'ENDED', [
      { tenantId: other.id, role: 'PRIMARY' },
      { tenantId: id, role: 'CO_TENANT' },
    ]);
    const own = await addLease(f102!, 'ENDED', [{ tenantId: id, role: 'PRIMARY' }]);
    const issued = await addInvoice(shared, 'ISSUED', 1);
    const partial = await addInvoice(shared, 'PARTIALLY_PAID', 2);
    await addInvoice(shared, 'PAID', 3);
    await addInvoice(shared, 'VOID', 4);
    const ownIssued = await addInvoice(own, 'ISSUED', 5);

    const res = await archive(owner, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      "Can't archive this tenant while they have unpaid invoices: " +
        `${invoiceNumber(1)}, ${invoiceNumber(2)}, ${invoiceNumber(5)}. ` +
        'First get the invoices paid or voided.',
    );

    // Once they're paid or voided, PAID and VOID alone don't block.
    await prisma.invoice.updateMany({
      where: { id: { in: [issued, partial] } },
      data: { status: 'PAID', paidPaise: 100_000 },
    });
    await prisma.invoice.update({
      where: { id: ownIssued },
      data: { status: 'VOID', voidedAt: new Date() },
    });
    expect((await archive(owner, id)).status).toBe(200);
  });

  it('blocks on PENDING, HELD and IN_SETTLEMENT deposits, not SETTLED', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');
    const flatIds = await flats(owner, 4);
    const deposits: string[] = [];
    for (const [i, status] of (
      ['PENDING', 'HELD', 'IN_SETTLEMENT', 'SETTLED'] as const
    ).entries()) {
      const leaseId = await addLease(flatIds[i]!, 'ENDED', [{ tenantId: id, role: 'PRIMARY' }]);
      deposits.push(await addDeposit(leaseId, status));
    }

    const res = await archive(owner, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      "Can't archive this tenant while they have unsettled deposits: " +
        'flat 101 (PENDING), flat 102 (HELD), flat 103 (IN_SETTLEMENT). First settle the deposits.',
    );

    await prisma.deposit.updateMany({ data: { status: 'SETTLED', settledAt: new Date() } });
    expect((await archive(owner, id)).status).toBe(200);
  });

  it('names every kind of blocker in one message, at most 10 of each', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');
    const [f101] = await flats(owner, 1);
    const leaseId = await addLease(f101!, 'ACTIVE', [{ tenantId: id, role: 'PRIMARY' }]);
    for (let n = 1; n <= 12; n += 1) {
      await addInvoice(leaseId, 'ISSUED', n);
    }
    await addDeposit(leaseId, 'HELD');

    const res = await archive(owner, id);
    const firstTen = Array.from({ length: 10 }, (_, i) => invoiceNumber(i + 1)).join(', ');
    expect(res.body.error.message).toBe(
      "Can't archive this tenant while they have open leases: " +
        'flat 101 (floor 1, Sunrise Apartments, ACTIVE); ' +
        `unpaid invoices: ${firstTen}, and 2 more; ` +
        'unsettled deposits: flat 101 (HELD). ' +
        'First end or cancel the leases, get the invoices paid or voided and settle the deposits.',
    );
  });
});

// ── Unarchive ──

describe('POST /tenants/:id/unarchive', () => {
  it('puts the tenant back with login still off; enabling is a separate step', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const archived = await archive(owner, tenant.tenantId);
    const archivedAt = archived.body.tenant.archivedAt;

    const res = await api(owner).post(`/tenants/${tenant.tenantId}/unarchive`, {});
    expect(res.status).toBe(200);
    expect(res.body.tenant).toMatchObject({
      archivedAt: null,
      loginEnabled: false,
      accountStatus: 'DISABLED',
    });
    expect(await audits('ENTITY_UNARCHIVED')).toEqual([
      expect.objectContaining({
        entityType: 'TENANT',
        entityId: tenant.tenantId,
        before: { archivedAt },
        after: { archivedAt: null },
      }),
    ]);
    expect((await postLogin({ email: tenant.email, password: PASSWORD })).status).toBe(403);

    // Back in the register, editable, and able to log in once enabled (old password kept).
    expect((await api(owner).get('/tenants')).body.items).toHaveLength(1);
    expect(
      (await api(owner).patch(`/tenants/${tenant.tenantId}`, { occupation: 'X' })).status,
    ).toBe(200);
    expect((await api(owner).post(`/tenants/${tenant.tenantId}/enable-login`, {})).status).toBe(
      200,
    );
    expect((await postLogin({ email: tenant.email, password: PASSWORD })).status).toBe(200);
  });

  it("keeps an archived tenant's email taken, and says how to get them back", async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');
    await newTenant(owner, 'rahul@example.com');
    expect((await archive(owner, id)).status).toBe(200);

    const body = { name: 'Priya Again', sendInvite: false };
    const archivedEmail = await api(owner).post('/tenants', {
      ...body,
      email: 'priya@example.com',
    });
    expect(archivedEmail.status).toBe(409);
    expect(archivedEmail.body.error).toEqual({
      code: 'EMAIL_TAKEN',
      message: 'This email belongs to an archived tenant. Unarchive them instead.',
    });
    for (const email of ['rahul@example.com', 'owner@example.com']) {
      const res = await api(owner).post('/tenants', { ...body, email });
      expect(res.status).toBe(409);
      expect(res.body.error.message, email).toBe('A user with this email already exists');
    }
  });
});

// ── Races ──

describe('races', () => {
  it('R1: an enable-login waits for an archive in progress, then gets 409', async () => {
    const owner = await ownerToken();
    const { id, userId } = await newTenant(owner, 'priya@example.com');
    expect((await api(owner).post(`/tenants/${id}/disable-login`, {})).status).toBe(200);

    const locked = pauseArchiveAfterLocks();
    const archiving = track(archive(owner, id));
    await locked;
    const enable = track(api(owner).post(`/tenants/${id}/enable-login`, {}));
    await wait(200);
    expect(enable.isDone()).toBe(false);

    expect((await archiving.promise).status).toBe(200);
    const res = await enable.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ARCHIVED');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.loginEnabled).toBe(false);
  });

  it('R2: an invite accept waits for an archive in progress, then finds the link dead', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);

    const locked = pauseArchiveAfterLocks();
    const archiving = track(archive(owner, tenant.tenantId));
    await locked;
    const accept = track(postAccept({ token: tenant.token, password: PASSWORD }));
    await wait(300); // past the accept's password hashing, to its Tenant lock
    expect(accept.isDone()).toBe(false);

    expect((await archiving.promise).status).toBe(200);
    const res = await accept.promise;
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INVITE');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: tenant.userId } });
    expect(user.passwordHash).toBeNull();
    expect(await families(tenant.userId)).toEqual([]);
  });

  it('R3: a PATCH waits for an archive in progress, then gets 409 and changes nothing', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, 'priya@example.com');

    const locked = pauseArchiveAfterLocks();
    const archiving = track(archive(owner, id));
    await locked;
    const patch = track(api(owner).patch(`/tenants/${id}`, { name: 'Changed', occupation: 'X' }));
    await wait(200);
    expect(patch.isDone()).toBe(false);

    expect((await archiving.promise).status).toBe(200);
    const res = await patch.promise;
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ARCHIVED');
    const row = await prisma.tenant.findUniqueOrThrow({ where: { id }, include: { user: true } });
    expect(row.user.name).toBe('Priya Sharma');
    expect(row.occupation).toBeNull();
  });
});

// ── Access ──

describe('access', () => {
  it('needs an Owner token on both routes', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const id = randomUUID();
    for (const action of ['archive', 'unarchive']) {
      const path = `/api/v1/tenants/${id}/${action}`;
      const anonymous = await request(app).post(path).send({});
      expect(anonymous.status, action).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

      const asTenant = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${tenantToken}`)
        .send({});
      expect(asTenant.status, action).toBe(403);
      expect(asTenant.body.error.code).toBe('FORBIDDEN');
    }
  });
});
