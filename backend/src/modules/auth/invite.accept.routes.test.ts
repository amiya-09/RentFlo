import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { claimInvite } from '../../lib/inviteTokens.js';
import { verifyAccessToken, signAccessToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { sha256Hex } from '../../lib/tokens.js';
import { ALLOWED_ORIGIN, createUser, getRefreshCookie } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { ACCEPT_INVITE_IP_LIMIT } from './inviteRateLimit.js';
import { sessionStore } from './session.store.js';

// Piece 7: POST /api/v1/auth/invite/accept against the real app, test Postgres and Redis.
// Invites are made through the real POST /tenants; the fake mailer hands us the link.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// Real implementations wrapped in vi.fn, so a test can pause or fail one call:
// hashPassword runs before the transaction, claimInvite inside it (after the Tenant lock).
vi.mock('../../lib/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/password.js')>();
  return { ...actual, hashPassword: vi.fn(actual.hashPassword) };
});
vi.mock('../../lib/inviteTokens.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/inviteTokens.js')>();
  return { ...actual, claimInvite: vi.fn(actual.claimInvite) };
});
const hashSpy = vi.mocked(hashPassword);
const claimSpy = vi.mocked(claimInvite);

const NEW_PASSWORD = 'a brand new passphrase';
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  fakeMailer.reset();
  hashSpy.mockClear();
  claimSpy.mockClear();
});

async function ownerToken(): Promise<string> {
  const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

// Creates a tenant through the API and returns the raw token from the emailed link.
async function invitedTenant(owner: string, email = 'priya@example.com') {
  const res = await request(app)
    .post('/api/v1/tenants')
    .set('Authorization', `Bearer ${owner}`)
    .send({ name: 'Priya Sharma', email });
  expect(res.status).toBe(201);
  return {
    tenantId: res.body.tenant.id as string,
    userId: res.body.tenant.userId as string,
    email,
    token: latestToken(),
  };
}

function latestToken(): string {
  const link = fakeMailer.sent.at(-1)?.link ?? '';
  const token = /#token=([A-Za-z0-9_-]{43})$/.exec(link)?.[1];
  if (!token) throw new Error(`No invite link was sent (${link})`);
  return token;
}

function postAccept(body: object, cookie?: string) {
  const req = request(app).post('/api/v1/auth/invite/accept').set('Origin', ALLOWED_ORIGIN);
  return (cookie === undefined ? req : req.set('Cookie', `rf_rt=${cookie}`)).send(body);
}

function resend(owner: string, tenantId: string) {
  return request(app)
    .post(`/api/v1/tenants/${tenantId}/invite`)
    .set('Authorization', `Bearer ${owner}`);
}

function postLogin(email: string, password: string) {
  return request(app)
    .post('/api/v1/auth/login')
    .set('Origin', ALLOWED_ORIGIN)
    .send({ email, password });
}

async function isLive(rawToken: string): Promise<boolean> {
  const row = await prisma.authToken.findUnique({ where: { tokenHash: sha256Hex(rawToken) } });
  return row !== null && row.usedAt === null && row.expiresAt > new Date();
}

const passwordHashOf = async (userId: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Holds the next claimInvite call open for 300 ms right after it claims, i.e. inside the
// transaction with the Tenant row locked. Resolves `inside` once it gets there.
function pauseAfterNextClaim(): Promise<void> {
  let reached!: () => void;
  const inside = new Promise<void>((resolve) => (reached = resolve));
  claimSpy.mockImplementationOnce(async (...args) => {
    const real = await vi.importActual<typeof import('../../lib/inviteTokens.js')>(
      '../../lib/inviteTokens.js',
    );
    const claimed = await real.claimInvite(...args);
    reached();
    await wait(300);
    return claimed;
  });
  return inside;
}

describe('POST /api/v1/auth/invite/accept', () => {
  it('sets the password and logs the tenant in, exactly like login', async () => {
    const tenant = await invitedTenant(await ownerToken());
    const auditsBefore = await prisma.auditLog.count();

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.get('Cache-Control')).toBe('no-store');
    expect(res.body.expiresIn).toBe(15 * 60);
    expect(res.body.user).toEqual({
      id: tenant.userId,
      email: tenant.email,
      name: 'Priya Sharma',
      role: 'TENANT',
    });
    await expect(verifyAccessToken(res.body.accessToken)).resolves.toEqual({
      userId: tenant.userId,
      role: 'TENANT',
    });
    const cookie = getRefreshCookie(res);
    expect(cookie.attributes).toContain('Path=/api/v1/auth');
    expect(cookie.attributes).toContain('HttpOnly');
    expect(cookie.attributes).toContain('SameSite=Strict');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: tenant.userId } });
    expect(await verifyPassword(NEW_PASSWORD, user.passwordHash ?? '')).toBe(true);
    expect(user.lastLoginAt).toBeInstanceOf(Date);
    const token = await prisma.authToken.findUniqueOrThrow({
      where: { tokenHash: sha256Hex(tenant.token) },
    });
    expect(token.usedAt).toBeInstanceOf(Date);
    expect(await prisma.auditLog.count()).toBe(auditsBefore); // accepting isn't audited

    const refresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `rf_rt=${cookie.value}`);
    expect(refresh.status).toBe(200);
  });

  it('lets the tenant log in with the new password afterwards', async () => {
    const tenant = await invitedTenant(await ownerToken());
    await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect((await postLogin(tenant.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('answers every dead token with one identical 400, without running scrypt', async () => {
    const owner = await ownerToken();
    const used = await invitedTenant(owner, 'used@example.com');
    expect((await postAccept({ token: used.token, password: NEW_PASSWORD })).status).toBe(200);
    const replaced = await invitedTenant(owner, 'replaced@example.com');
    expect((await resend(owner, replaced.tenantId)).status).toBe(200);
    const expired = await invitedTenant(owner, 'expired@example.com');
    await prisma.authToken.update({
      where: { tokenHash: sha256Hex(expired.token) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    hashSpy.mockClear();

    const tokens = {
      unknown: 'x'.repeat(43),
      malformed: 'abc',
      expired: expired.token,
      used: used.token,
      replaced: replaced.token,
    };
    const bodies: string[] = [];
    for (const [kind, token] of Object.entries(tokens)) {
      const res = await postAccept({ token, password: NEW_PASSWORD });
      expect(res.status, kind).toBe(400);
      expect(res.get('Set-Cookie'), kind).toBeUndefined();
      bodies.push(JSON.stringify(res.body));
    }

    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0] ?? '{}')).toEqual({
      error: {
        code: 'INVALID_INVITE',
        message: 'This invite link is invalid or has expired. Ask the owner to send a new one.',
      },
    });
    expect(hashSpy).not.toHaveBeenCalled(); // stopped by the pre-check
    expect(await passwordHashOf(replaced.userId)).toBeNull();
  });

  it('answers 400 Validation failed for a missing token or password', async () => {
    for (const body of [{ password: NEW_PASSWORD }, { token: 'abc' }, {}]) {
      const res = await postAccept(body);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
    }
  });

  it('accepts passwords of 12 to 128 characters only', async () => {
    const owner = await ownerToken();
    const a = await invitedTenant(owner, 'a@example.com');
    hashSpy.mockClear(); // creating the Owner hashed their password
    for (const password of ['x'.repeat(11), 'x'.repeat(129)]) {
      expect((await postAccept({ token: a.token, password })).status).toBe(400);
    }
    expect(await isLive(a.token)).toBe(true); // rejected attempts changed nothing
    expect(hashSpy).not.toHaveBeenCalled();

    expect((await postAccept({ token: a.token, password: 'x'.repeat(12) })).status).toBe(200);
    const b = await invitedTenant(owner, 'b@example.com');
    expect((await postAccept({ token: b.token, password: 'y'.repeat(128) })).status).toBe(200);
  });

  it('refuses a disabled tenant with 403, and the same link works once re-enabled', async () => {
    const tenant = await invitedTenant(await ownerToken());
    await prisma.user.update({ where: { id: tenant.userId }, data: { loginEnabled: false } });

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LOGIN_DISABLED');
    expect(await passwordHashOf(tenant.userId)).toBeNull();
    expect(await isLive(tenant.token)).toBe(true); // the claim was rolled back

    await prisma.user.update({ where: { id: tenant.userId }, data: { loginEnabled: true } });
    expect((await postAccept({ token: tenant.token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('refuses an archived tenant with 403 and keeps the link usable', async () => {
    const tenant = await invitedTenant(await ownerToken());
    await prisma.tenant.update({
      where: { id: tenant.tenantId },
      data: { archivedAt: new Date() },
    });

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LOGIN_DISABLED');
    expect(await passwordHashOf(tenant.userId)).toBeNull();
    expect(await isLive(tenant.token)).toBe(true);
  });

  it('refuses an invite token that belongs to the Owner (not a tenant)', async () => {
    const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
    const raw = 'o'.repeat(43);
    await prisma.authToken.create({
      data: {
        userId: owner.id,
        type: 'INVITE',
        tokenHash: sha256Hex(raw),
        expiresAt: new Date(Date.now() + DAY_MS),
      },
    });

    const res = await postAccept({ token: raw, password: NEW_PASSWORD });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INVITE');
    expect(await passwordHashOf(owner.id)).toBe(owner.passwordHash);
    expect(await isLive(raw)).toBe(true);
  });

  it('refuses a tenant who already has a password, even with a live token', async () => {
    const tenant = await invitedTenant(await ownerToken());
    await prisma.user.update({
      where: { id: tenant.userId },
      data: { passwordHash: 'scrypt$placeholder' },
    });

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INVITE');
    expect(await passwordHashOf(tenant.userId)).toBe('scrypt$placeholder');
  });

  it('expires every other live invite of that tenant', async () => {
    const tenant = await invitedTenant(await ownerToken());
    const other = 'z'.repeat(43);
    await prisma.authToken.create({
      data: {
        userId: tenant.userId,
        type: 'INVITE',
        tokenHash: sha256Hex(other),
        expiresAt: new Date(Date.now() + DAY_MS),
      },
    });

    expect((await postAccept({ token: tenant.token, password: NEW_PASSWORD })).status).toBe(200);

    expect(await isLive(other)).toBe(false);
    const stillThere = await prisma.authToken.findUnique({
      where: { tokenHash: sha256Hex(other) },
    });
    expect(stillThere?.usedAt).toBeNull(); // expired, not marked used or deleted
  });

  it("revokes the browser's existing session before starting the new one", async () => {
    const someone = await createUser();
    const earlier = await postLogin(someone.email, 'correct horse battery staple');
    const oldCookie = getRefreshCookie(earlier).value;
    const tenant = await invitedTenant(await ownerToken());

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD }, oldCookie);

    expect(res.status).toBe(200);
    expect(await sessionStore.rotateSession(oldCookie)).toEqual({ status: 'REVOKED' });
    expect(await redis.smembers(`auth:user:${someone.id}:fams`)).toEqual([]);
  });

  it('lets only one of two overlapping accepts through', async () => {
    const tenant = await invitedTenant(await ownerToken());
    // The first is held inside its transaction, after claiming, while the second arrives.
    const inside = pauseAfterNextClaim();
    const first = postAccept({ token: tenant.token, password: NEW_PASSWORD }).then((r) => r);
    await inside;
    const second = await postAccept({ token: tenant.token, password: 'a different passphrase' });

    expect([(await first).status, second.status]).toEqual([200, 400]);
    expect(second.body.error.code).toBe('INVALID_INVITE');
    expect(await redis.smembers(`auth:user:${tenant.userId}:fams`)).toHaveLength(1);
    expect((await postLogin(tenant.email, NEW_PASSWORD)).status).toBe(200);
    expect((await postLogin(tenant.email, 'a different passphrase')).status).toBe(401);
  });

  it('refuses a link that the Owner replaced while the password was being hashed', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);
    // Pause the accept in scrypt, after its pre-check passed and before its transaction.
    const real =
      await vi.importActual<typeof import('../../lib/password.js')>('../../lib/password.js');
    let reached!: () => void;
    const hashing = new Promise<void>((resolve) => (reached = resolve));
    hashSpy.mockImplementationOnce(async (password) => {
      reached();
      await wait(300);
      return real.hashPassword(password);
    });

    const accept = postAccept({ token: tenant.token, password: NEW_PASSWORD }).then((r) => r);
    await hashing;
    expect((await resend(owner, tenant.tenantId)).status).toBe(200);
    const res = await accept;

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INVITE');
    expect(await passwordHashOf(tenant.userId)).toBeNull();
    // The new link from the re-send works.
    expect((await postAccept({ token: latestToken(), password: NEW_PASSWORD })).status).toBe(200);
  });

  it('makes a re-send that arrives mid-accept wait, then refuse (409)', async () => {
    const owner = await ownerToken();
    const tenant = await invitedTenant(owner);
    const inside = pauseAfterNextClaim();

    const accept = postAccept({ token: tenant.token, password: NEW_PASSWORD }).then((r) => r);
    await inside;
    const res = await resend(owner, tenant.tenantId);

    expect((await accept).status).toBe(200);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVITE_NOT_ALLOWED');
    const live = await prisma.authToken.count({
      where: { userId: tenant.userId, usedAt: null, expiresAt: { gt: new Date() } },
    });
    expect(live).toBe(0);
    expect(fakeMailer.sent).toHaveLength(1); // only the original invite
  });

  it('keeps the link usable if hashing the password fails', async () => {
    const tenant = await invitedTenant(await ownerToken());
    hashSpy.mockRejectedValueOnce(new Error('scrypt failed'));

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(500);
    expect(await isLive(tenant.token)).toBe(true);
    expect(await passwordHashOf(tenant.userId)).toBeNull();
    expect((await postAccept({ token: tenant.token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('answers 500 if Redis fails after the commit, but the account is active', async () => {
    const tenant = await invitedTenant(await ownerToken());
    const createSession = vi
      .spyOn(sessionStore, 'createSession')
      .mockRejectedValueOnce(new Error('Redis is down'));
    let res: request.Response;
    try {
      res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });
    } finally {
      createSession.mockRestore();
    }

    expect(res.status).toBe(500);
    expect(await isLive(tenant.token)).toBe(false); // used: retrying the link won't work
    expect((await postLogin(tenant.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('blocks a request from another site before doing anything', async () => {
    const tenant = await invitedTenant(await ownerToken());

    const res = await request(app)
      .post('/api/v1/auth/invite/accept')
      .set('Origin', 'https://evil.example')
      .send({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNTRUSTED_ORIGIN');
    expect(await isLive(tenant.token)).toBe(true);
  });

  it(`allows ${ACCEPT_INVITE_IP_LIMIT} attempts per IP, counting invalid bodies, then 429`, async () => {
    const tenant = await invitedTenant(await ownerToken());
    for (let i = 0; i < ACCEPT_INVITE_IP_LIMIT; i++) {
      expect((await postAccept({})).status).toBe(400); // counted before Zod
    }

    const res = await postAccept({ token: tenant.token, password: NEW_PASSWORD });

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(await isLive(tenant.token)).toBe(true);
  });
});
