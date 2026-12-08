import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { lockTenantById, lockTenantByUserId } from '../../lib/tenantLocks.js';
import { ALLOWED_ORIGIN, createUser, getRefreshCookie, postLogin } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { invitedTenant, postAccept } from '../../test/tenantHelpers.js';
import { sessionStore } from '../auth/session.store.js';

// Piece 11: the tenant register (list, search, detail, edit) and login disable/enable,
// against the real app, test Postgres and Redis db 1.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real Tenant-row locks wrapped in vi.fn, so a race test can pause an invite accept or
// re-send while it holds the lock.
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return {
    ...actual,
    lockTenantById: vi.fn(actual.lockTenantById),
    lockTenantByUserId: vi.fn(actual.lockTenantByUserId),
  };
});
const byIdSpy = vi.mocked(lockTenantById);
const byUserIdSpy = vi.mocked(lockTenantByUserId);

const PASSWORD = 'a brand new passphrase';

beforeEach(() => {
  fakeMailer.reset();
  byIdSpy.mockClear();
  byUserIdSpy.mockClear();
});

// Spies made with vi.spyOn (on sessionStore and console) go back to the real methods.
afterEach(() => {
  vi.restoreAllMocks();
});

// A tenant who accepted their invite: has a password and one live session (the cookie).
async function activeTenant(owner: string, email = 'priya@example.com') {
  const tenant = await invitedTenant(owner, email);
  const res = await postAccept({ token: tenant.token, password: PASSWORD });
  expect(res.status).toBe(200);
  return { ...tenant, cookie: getRefreshCookie(res).value };
}

function refresh(cookie: string) {
  return request(app)
    .post('/api/v1/auth/refresh')
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', `rf_rt=${cookie}`);
}

// The session families Redis still holds for this user.
function families(userId: string): Promise<string[]> {
  return redis.smembers(`auth:user:${userId}:fams`);
}

async function newTenant(owner: string, body: object): Promise<{ id: string; userId: string }> {
  const res = await api(owner).post('/tenants', { sendInvite: false, ...body });
  expect(res.status).toBe(201);
  return res.body.tenant;
}

function names(body: { items: { name: string }[] }): string[] {
  return body.items.map((item) => item.name);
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

describe('the register', () => {
  it('lists tenants oldest first with a cursor, hiding archived ones, without secrets', async () => {
    const owner = await ownerToken();
    for (const [name, email] of [
      ['Asha', 'asha@example.com'],
      ['Bala', 'bala@example.com'],
      ['Chitra', 'chitra@example.com'],
      ['Deepak', 'deepak@example.com'],
    ]) {
      await newTenant(owner, { name, email });
    }
    const bala = await prisma.tenant.findFirstOrThrow({ where: { user: { name: 'Bala' } } });
    await prisma.tenant.update({ where: { id: bala.id }, data: { archivedAt: new Date() } });

    const first = await api(owner).get('/tenants?limit=2');
    expect(first.status).toBe(200);
    expect(names(first.body)).toEqual(['Asha', 'Chitra']);
    const second = await api(owner).get(`/tenants?limit=2&cursor=${first.body.nextCursor}`);
    expect(names(second.body)).toEqual(['Deepak']);
    expect(second.body.nextCursor).toBeNull();

    const all = await api(owner).get('/tenants?archived=true');
    expect(names(all.body)).toEqual(['Asha', 'Bala', 'Chitra', 'Deepak']);
    expect(JSON.stringify(all.body)).not.toMatch(/passwordHash|tokenHash|authTokens/);
    expect((await api(owner).get('/tenants?archived=yes')).status).toBe(400);
  });

  it('searches name, email and phone, ignoring case, in any phone form', async () => {
    const owner = await ownerToken();
    await newTenant(owner, {
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: '98765 43210',
    });
    await newTenant(owner, { name: 'Rahul Verma', email: 'rahul@corp.in', phone: '91234 56789' });
    await newTenant(owner, { name: 'Anita Rao', email: 'anita@example.com' });

    const cases: [string, string[]][] = [
      ['priya', ['Priya Sharma']],
      ['SHARMA', ['Priya Sharma']],
      ['EXAMPLE.com', ['Priya Sharma', 'Anita Rao']],
      ['98765 43210', ['Priya Sharma']],
      ['98765-43210', ['Priya Sharma']],
      ['+91 98765 43210', ['Priya Sharma']],
      ['09876543210', ['Priya Sharma']], // leading 0 dropped
      ['919876543210', ['Priya Sharma']], // leading 91 dropped
      ['91234', ['Rahul Verma']], // a partial number is matched as typed
      ['   ', ['Priya Sharma', 'Rahul Verma', 'Anita Rao']], // empty = no search
      ['nobody', []],
    ];
    for (const [search, expected] of cases) {
      const res = await api(owner).get(`/tenants?search=${encodeURIComponent(search)}`);
      expect(res.status, search).toBe(200);
      expect(names(res.body), search).toEqual(expected);
    }
    expect((await api(owner).get(`/tenants?search=${'x'.repeat(101)}`)).status).toBe(400);
  });

  it('matches % and _ literally, and pages through search results', async () => {
    const owner = await ownerToken();
    for (const [i, name] of ['Axb One', 'A_b Two', 'Rate 50% Three', 'Rate 500 Four'].entries()) {
      await newTenant(owner, { name, email: `t${i}@example.com` });
    }

    for (const [search, expected] of [
      ['a_b', ['A_b Two']],
      ['50%', ['Rate 50% Three']],
      ['%', ['Rate 50% Three']],
      ['\\', []],
    ] as const) {
      const res = await api(owner).get(`/tenants?search=${encodeURIComponent(search)}`);
      expect(names(res.body), search).toEqual(expected);
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `search=rate&limit=1${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await api(owner).get(`/tenants?${query}`);
      seen.push(...names(res.body));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(seen).toEqual(['Rate 50% Three', 'Rate 500 Four']);
  });

  it('derives each account status', async () => {
    const owner = await ownerToken();
    await newTenant(owner, { name: 'No Invite', email: 'none@example.com' });
    await invitedTenant(owner, 'pending@example.com');
    const expired = await invitedTenant(owner, 'expired@example.com');
    await prisma.authToken.updateMany({
      where: { userId: expired.userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await activeTenant(owner, 'active@example.com');
    // Disabled *with* a password: DISABLED wins over ACTIVE.
    const disabled = await activeTenant(owner, 'disabled@example.com');
    await prisma.user.update({ where: { id: disabled.userId }, data: { loginEnabled: false } });

    const res = await api(owner).get('/tenants');
    const status = Object.fromEntries(
      res.body.items.map((item: { email: string; accountStatus: string }) => [
        item.email,
        item.accountStatus,
      ]),
    );
    expect(status).toEqual({
      'none@example.com': 'NO_INVITE',
      'pending@example.com': 'INVITE_PENDING',
      'expired@example.com': 'INVITE_EXPIRED',
      'active@example.com': 'ACTIVE',
      'disabled@example.com': 'DISABLED',
    });
  });

  it('shows the detail with profile fields and the live invite; 404 for others', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);
    const invite = await prisma.authToken.findFirstOrThrow({ where: { userId: tenant.userId } });

    const res = await api(owner).get(`/tenants/${tenant.tenantId}`);
    expect(res.status).toBe(200);
    expect(res.body.tenant).toEqual({
      id: tenant.tenantId,
      userId: tenant.userId,
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: null,
      loginEnabled: true,
      hasPassword: false,
      accountStatus: 'INVITE_PENDING',
      archivedAt: null,
      createdAt: expect.any(String),
      alternatePhone: null,
      permanentAddress: null,
      occupation: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      notes: null,
      lastLoginAt: null,
      updatedAt: expect.any(String),
      invite: { expiresAt: invite.expiresAt.toISOString() },
    });

    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    for (const id of [ownerUser.id, randomUUID(), 'not-a-uuid']) {
      const missing = await api(owner).get(`/tenants/${id}`);
      expect(missing.status, id).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Tenant not found' });
    }
  });
});

describe('PATCH /tenants/:id', () => {
  it('sets, normalises and clears fields, and rejects bad bodies', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, { name: 'Priya Sharma', email: 'priya@example.com' });

    const set = await api(owner).patch(`/tenants/${id}`, {
      name: ' Priya S ',
      phone: '098765-43210',
      alternatePhone: '91234 56789',
      permanentAddress: ' 12 MG Road, Pune ',
      occupation: 'Engineer',
      emergencyContactName: 'Ravi Sharma',
      emergencyContactPhone: '+91 99887 76655',
      notes: 'Prefers WhatsApp',
    });
    expect(set.status).toBe(200);
    expect(set.body.tenant).toMatchObject({
      name: 'Priya S',
      email: 'priya@example.com',
      phone: '+919876543210',
      alternatePhone: '+919123456789',
      permanentAddress: '12 MG Road, Pune',
      occupation: 'Engineer',
      emergencyContactName: 'Ravi Sharma',
      emergencyContactPhone: '+919988776655',
      notes: 'Prefers WhatsApp',
    });

    const cleared = await api(owner).patch(`/tenants/${id}`, {
      phone: null,
      alternatePhone: null,
      permanentAddress: null,
      occupation: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      notes: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.tenant).toMatchObject({
      name: 'Priya S', // absent = left alone
      phone: null,
      alternatePhone: null,
      permanentAddress: null,
      occupation: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      notes: null,
    });

    for (const body of [
      {},
      { email: 'new@example.com' }, // a later piece
      { loginEnabled: false }, // only through disable-login
      { archivedAt: new Date().toISOString() },
      { nmae: 'Typo' },
      { name: null }, // the name can't be cleared
      { phone: '12345' },
    ]) {
      const res = await api(owner).patch(`/tenants/${id}`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    for (const missing of [randomUUID(), 'not-a-uuid']) {
      expect((await api(owner).patch(`/tenants/${missing}`, { name: 'X' })).status).toBe(404);
    }
  });

  it('refuses an archived tenant and changes nothing', async () => {
    const owner = await ownerToken();
    const { id } = await newTenant(owner, { name: 'Priya Sharma', email: 'priya@example.com' });
    await prisma.tenant.update({ where: { id }, data: { archivedAt: new Date() } });

    const res = await api(owner).patch(`/tenants/${id}`, { name: 'Changed', occupation: 'X' });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'This tenant is archived. Unarchive them first.',
    });
    const row = await prisma.tenant.findUniqueOrThrow({ where: { id }, include: { user: true } });
    expect(row.user.name).toBe('Priya Sharma');
    expect(row.occupation).toBeNull();
  });
});

describe('disable and enable login', () => {
  it('disables login: sessions end, login is refused, and it is audited', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    expect(await families(tenant.userId)).toHaveLength(1);

    const res = await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {});
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(true);
    expect(res.body.tenant).toMatchObject({ loginEnabled: false, accountStatus: 'DISABLED' });

    expect(await families(tenant.userId)).toEqual([]);
    expect((await refresh(tenant.cookie)).status).toBe(401);
    const login = await postLogin({ email: tenant.email, password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('LOGIN_DISABLED');

    const rows = await prisma.auditLog.findMany({ where: { action: 'TENANT_LOGIN_DISABLED' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'TENANT',
      entityId: tenant.tenantId,
      before: { loginEnabled: true },
      after: { loginEnabled: false, expiredInvites: 0 },
    });
    expect(['127.0.0.1', '::1']).toContain(rows[0]?.ip);
  });

  it('disabling a tenant with a pending invite kills the invite link', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);

    const res = await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {});
    expect(res.status).toBe(200);
    expect(res.body.tenant).toMatchObject({ accountStatus: 'DISABLED', invite: null });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'TENANT_LOGIN_DISABLED' },
    });
    expect(audit.after).toEqual({ loginEnabled: false, expiredInvites: 1 });

    const accept = await postAccept({ token: tenant.token, password: PASSWORD });
    expect(accept.status).toBe(400);
    expect(accept.body.error.code).toBe('INVALID_INVITE');
  });

  it('still disables (200, sessionsRevoked false) when Redis fails after the commit', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    const family = 'f'.repeat(40); // stands in for a session id an error might echo
    vi.spyOn(sessionStore, 'revokeAllSessions').mockRejectedValueOnce(
      new Error(`Connection lost while deleting auth:fam:${family}`),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {});
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(false);
    expect(res.body.tenant.loginEnabled).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: 'TENANT_LOGIN_DISABLED' } })).toBe(1);

    // The log line has the tenant id and the error, never a session id.
    expect(log).toHaveBeenCalledWith('Revoking sessions after disabling login failed', {
      tenantId: tenant.tenantId,
      error: 'Error: Connection lost while deleting auth:fam:[redacted]',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(family);

    // The session survived the failed revoke, but refresh re-reads loginEnabled.
    expect(await families(tenant.userId)).toHaveLength(1);
    expect((await refresh(tenant.cookie)).status).toBe(401);
    expect(await families(tenant.userId)).toEqual([]);
  });

  it('enables login, first ending any session a failed revoke left, without sending email', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    vi.spyOn(sessionStore, 'revokeAllSessions').mockRejectedValueOnce(new Error('Redis down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {})).status).toBe(
      200,
    );
    expect(await families(tenant.userId)).toHaveLength(1); // left behind

    const res = await api(owner).post(`/tenants/${tenant.tenantId}/enable-login`, {});
    expect(res.status).toBe(200);
    expect(res.body.tenant).toMatchObject({ loginEnabled: true, accountStatus: 'ACTIVE' });
    expect(await families(tenant.userId)).toEqual([]);
    expect((await refresh(tenant.cookie)).status).toBe(401); // the old session stays dead
    expect((await postLogin({ email: tenant.email, password: PASSWORD })).status).toBe(200);
    expect(
      await prisma.auditLog.findFirstOrThrow({ where: { action: 'TENANT_LOGIN_ENABLED' } }),
    ).toMatchObject({ before: { loginEnabled: false }, after: { loginEnabled: true } });

    // A tenant who never accepted: enabling sends nothing; the status says to re-send.
    const invited = await invitedTenant(owner, 'rahul@example.com');
    const emailsBefore = fakeMailer.sent.length;
    await api(owner).post(`/tenants/${invited.tenantId}/disable-login`, {});
    const enabled = await api(owner).post(`/tenants/${invited.tenantId}/enable-login`, {});
    expect(enabled.body.tenant.accountStatus).toBe('INVITE_EXPIRED');
    expect(fakeMailer.sent.length).toBe(emailsBefore);
  });

  it('refuses a repeat, and enabling an archived tenant, without audit rows', async () => {
    const owner = await ownerToken();
    const { id, userId } = await newTenant(owner, { name: 'Priya', email: 'priya@example.com' });

    const enabledAlready = await api(owner).post(`/tenants/${id}/enable-login`, {});
    expect(enabledAlready.status).toBe(409);
    expect(enabledAlready.body.error).toEqual({
      code: 'LOGIN_ALREADY_ENABLED',
      message: "This tenant's login is already enabled.",
    });

    expect((await api(owner).post(`/tenants/${id}/disable-login`, {})).status).toBe(200);
    const disabledAlready = await api(owner).post(`/tenants/${id}/disable-login`, {});
    expect(disabledAlready.status).toBe(409);
    expect(disabledAlready.body.error).toEqual({
      code: 'LOGIN_ALREADY_DISABLED',
      message: "This tenant's login is already disabled.",
    });

    await prisma.tenant.update({ where: { id }, data: { archivedAt: new Date() } });
    const archived = await api(owner).post(`/tenants/${id}/enable-login`, {});
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe('ARCHIVED');
    expect(await prisma.auditLog.count()).toBe(1); // only the one real disable

    // Disabling an archived tenant is allowed (a security action is never blocked).
    await prisma.user.update({ where: { id: userId }, data: { loginEnabled: true } });
    expect((await api(owner).post(`/tenants/${id}/disable-login`, {})).status).toBe(200);

    for (const missing of [randomUUID(), 'not-a-uuid']) {
      for (const action of ['disable-login', 'enable-login']) {
        const res = await api(owner).post(`/tenants/${missing}/${action}`, {});
        expect(res.status).toBe(404);
        expect(res.body.error.message).toBe('Tenant not found');
      }
    }
  });
});

describe('races', () => {
  // Pauses the next call of a Tenant-row lock for 300 ms after it has the lock.
  function pauseAfterLock(spy: typeof byIdSpy | typeof byUserIdSpy): Promise<void> {
    let reached!: () => void;
    const locked = new Promise<void>((resolve) => (reached = resolve));
    spy.mockImplementationOnce(async (tx, id) => {
      const real = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
        '../../lib/tenantLocks.js',
      );
      const result =
        spy === byIdSpy ? await real.lockTenantById(tx, id) : await real.lockTenantByUserId(tx, id);
      reached();
      await wait(300);
      return result;
    });
    return locked;
  }

  it('R1: a disable waits for an invite accept holding the tenant lock', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);
    const locked = pauseAfterLock(byUserIdSpy);
    const accept = track(postAccept({ token: tenant.token, password: PASSWORD }));
    await locked;

    const disable = track(api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {}));
    await wait(200);
    expect(disable.isDone()).toBe(false);

    // The accept commits first (it may still answer 403 if the disable lands before its
    // session starts); the disable then runs and ends any session.
    expect([200, 403]).toContain((await accept.promise).status);
    expect((await disable.promise).status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: tenant.userId } });
    expect(user.loginEnabled).toBe(false);
    expect(user.passwordHash).not.toBeNull();
    expect(await families(tenant.userId)).toEqual([]);
  });

  it('R2: a disable waits for an invite re-send, then expires the new invite', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);
    const locked = pauseAfterLock(byIdSpy);
    const resend = track(api(owner).post(`/tenants/${tenant.tenantId}/invite`, {}));
    await locked;

    const disable = track(api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {}));
    await wait(200);
    expect(disable.isDone()).toBe(false);

    expect((await resend.promise).status).toBe(200);
    expect((await disable.promise).status).toBe(200);
    const live = await prisma.authToken.count({
      where: { userId: tenant.userId, usedAt: null, expiresAt: { gt: new Date() } },
    });
    expect(live).toBe(0);
  });

  it('R3a: a login in flight when login is disabled is refused, leaving no session', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);
    await sessionStore.revokeAllSessions(tenant.userId); // start from no sessions

    // Pause the login after its password and loginEnabled checks, just before it creates
    // its session.
    const realCreate = sessionStore.createSession;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    vi.spyOn(sessionStore, 'createSession').mockImplementationOnce(async (userId) => {
      reached();
      await wait(300);
      return realCreate(userId);
    });
    const login = track(postLogin({ email: tenant.email, password: PASSWORD }));
    await paused;

    // Login holds no lock, so the disable completes during the pause.
    expect((await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {})).status).toBe(
      200,
    );
    expect(login.isDone()).toBe(false);

    const res = await login.promise;
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LOGIN_DISABLED');
    expect(await families(tenant.userId)).toEqual([]);
  });

  it('R3b: a refresh in flight when login is disabled is refused, leaving no session', async () => {
    const owner = await ownerToken();
    const tenant = await activeTenant(owner);

    // Pause the refresh just after it has rotated the token in Redis.
    const realRotate = sessionStore.rotateSession;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    vi.spyOn(sessionStore, 'rotateSession').mockImplementationOnce(async (rawToken) => {
      const result = await realRotate(rawToken);
      reached();
      await wait(300);
      return result;
    });
    const pending = track(refresh(tenant.cookie));
    await paused;

    expect((await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {})).status).toBe(
      200,
    );
    expect(pending.isDone()).toBe(false);

    const res = await pending.promise;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SESSION_EXPIRED');
    expect(await families(tenant.userId)).toEqual([]);
  });
});

describe('access', () => {
  it('needs an Owner token on all five routes', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const id = randomUUID();
    const routes: ['get' | 'patch' | 'post', string][] = [
      ['get', '/tenants'],
      ['get', `/tenants/${id}`],
      ['patch', `/tenants/${id}`],
      ['post', `/tenants/${id}/disable-login`],
      ['post', `/tenants/${id}/enable-login`],
    ];
    for (const [method, path] of routes) {
      const anonymous = await request(app)[method](`/api/v1${path}`).send({ name: 'X' });
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

      const asTenant = await request(app)
        [method](`/api/v1${path}`)
        .set('Authorization', `Bearer ${tenantToken}`)
        .send({ name: 'X' });
      expect(asTenant.status, `${method} ${path}`).toBe(403);
      expect(asTenant.body.error.code).toBe('FORBIDDEN');
    }
  });
});
