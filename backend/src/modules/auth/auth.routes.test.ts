import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken, verifyAccessToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { sessionStore } from './session.store.js';

// A partial mock: the real password module, except verifyPassword is wrapped in vi.fn,
// which still runs the real code but records every call. vi.mock is hoisted above the
// imports, so auth.service.ts gets this version too.
// `typeof import('...')` is the type of the whole module, so `actual` is fully typed.
vi.mock('../../lib/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/password.js')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
const verifyPasswordSpy = vi.mocked(verifyPassword);

// These run the real app against the test Postgres and Redis db 1
// (src/test/setup.ts empties both before each test).

const ALLOWED_ORIGIN = 'http://localhost:5173'; // CORS_ORIGIN in vitest.config.ts
const PASSWORD = 'correct horse battery staple';

interface NewUser {
  email?: string;
  role?: Role;
  password?: string | null; // null = invited tenant who hasn't set a password yet
  loginEnabled?: boolean;
}

async function createUser(options: NewUser = {}) {
  const password = options.password === undefined ? PASSWORD : options.password;
  return prisma.user.create({
    data: {
      email: options.email ?? `tenant-${randomUUID()}@example.com`,
      role: options.role ?? 'TENANT',
      name: 'Test User',
      passwordHash: password === null ? null : await hashPassword(password),
      loginEnabled: options.loginEnabled ?? true,
    },
  });
}

function postLogin(body: object | string) {
  return request(app).post('/api/v1/auth/login').set('Origin', ALLOWED_ORIGIN).send(body);
}

// Splits "rf_rt=abc; Max-Age=...; Path=/api/v1/auth; HttpOnly" into its value and attributes.
function getRefreshCookie(res: request.Response): { value: string; attributes: string[] } {
  const cookie = res.get('Set-Cookie')?.find((c) => c.startsWith('rf_rt='));
  if (!cookie) throw new Error('Response did not set the rf_rt cookie');
  const [pair = '', ...attributes] = cookie.split('; ');
  return { value: pair.slice('rf_rt='.length), attributes };
}

// "scrypt$N$r$p$salt$hash" -> "scrypt$N$r$p"
function scryptCost(hash: string | null | undefined): string {
  return (hash ?? '').split('$').slice(0, 4).join('$');
}

beforeEach(() => {
  verifyPasswordSpy.mockClear(); // forget calls, keep the real implementation
});

describe('POST /api/v1/auth/login', () => {
  it('returns an access token and the public user, and records lastLoginAt', async () => {
    const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });

    const res = await postLogin({ email: 'owner@example.com', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.expiresIn).toBe(15 * 60);
    expect(res.body.user).toEqual({
      id: owner.id,
      email: 'owner@example.com',
      name: 'Test User',
      role: 'OWNER',
    });
    expect(JSON.stringify(res.body)).not.toContain('scrypt'); // no password hash leaked
    expect(res.get('Cache-Control')).toBe('no-store');
    await expect(verifyAccessToken(res.body.accessToken)).resolves.toEqual({
      userId: owner.id,
      role: 'OWNER',
    });

    const after = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(after.lastLoginAt).toBeInstanceOf(Date);
  });

  it('sets the refresh cookie with exactly the agreed flags', async () => {
    const user = await createUser();
    const res = await postLogin({ email: user.email, password: PASSWORD });

    const { attributes } = getRefreshCookie(res);
    // Express adds Expires alongside Max-Age for old browsers.
    expect(attributes.map((a) => a.split('=')[0]).sort()).toEqual([
      'Expires',
      'HttpOnly',
      'Max-Age',
      'Path',
      'SameSite',
    ]);
    expect(attributes).toContain('Path=/api/v1/auth');
    expect(attributes).toContain('Max-Age=2592000'); // 30 days, same as the Redis session
    expect(attributes).toContain('SameSite=Strict');
    expect(attributes).not.toContain('Secure'); // only in production
  });

  it('puts a live session for that user in the cookie', async () => {
    const user = await createUser();
    const res = await postLogin({ email: user.email, password: PASSWORD });

    const rotated = await sessionStore.rotateSession(getRefreshCookie(res).value);
    expect(rotated).toMatchObject({ status: 'OK', userId: user.id });
  });

  it('accepts the email with surrounding spaces and capitals', async () => {
    await createUser({ email: 'owner@example.com', role: 'OWNER' });
    const res = await postLogin({ email: '  Owner@Example.COM ', password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it('answers a wrong password, an unknown email and an invited tenant identically', async () => {
    const active = await createUser();
    const invited = await createUser({ password: null });
    const attempts = [
      { email: active.email, password: 'not the password' },
      { email: 'nobody@example.com', password: PASSWORD },
      { email: invited.email, password: PASSWORD },
    ];

    const responses: unknown[] = [];
    const hashesChecked: string[] = [];
    for (const attempt of attempts) {
      verifyPasswordSpy.mockClear();
      const res = await postLogin(attempt);
      // Every path runs exactly one scrypt check, so none of them is measurably faster.
      expect(verifyPasswordSpy).toHaveBeenCalledTimes(1);
      hashesChecked.push(verifyPasswordSpy.mock.calls[0]?.[1] ?? '');
      responses.push({ status: res.status, body: res.body, cookie: res.get('Set-Cookie') });
    }

    expect(responses[0]).toEqual({
      status: 401,
      body: { error: { message: 'Incorrect email or password', code: 'INVALID_CREDENTIALS' } },
      cookie: undefined,
    });
    expect(responses[1]).toEqual(responses[0]);
    expect(responses[2]).toEqual(responses[0]);

    // Unknown email and invited tenant both use the dummy hash: one hash, made once,
    // with the same cost settings as a real user's.
    const [realHash, dummyForUnknown, dummyForInvited] = hashesChecked;
    expect(dummyForUnknown).toBe(dummyForInvited);
    expect(dummyForUnknown).not.toBe(realHash);
    expect(scryptCost(dummyForUnknown)).toBe(scryptCost(active.passwordHash));

    expect(await redis.keys('auth:*')).toEqual([]); // no session for anyone
  });

  it('says an account is disabled (403) only after a correct password', async () => {
    const user = await createUser({ loginEnabled: false });

    const right = await postLogin({ email: user.email, password: PASSWORD });
    expect(right.status).toBe(403);
    expect(right.body.error.code).toBe('LOGIN_DISABLED');
    expect(right.get('Set-Cookie')).toBeUndefined();

    // With a wrong password it looks like any other failure, so it reveals nothing.
    const wrong = await postLogin({ email: user.email, password: 'not the password' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    expect(await redis.keys('auth:*')).toEqual([]);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.lastLoginAt).toBeNull();
  });

  it('returns 400 for a missing field, an over-long password and malformed JSON', async () => {
    const missing = await postLogin({ email: 'owner@example.com' });
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toBe('Validation failed');

    const tooLong = await postLogin({ email: 'owner@example.com', password: 'x'.repeat(129) });
    expect(tooLong.status).toBe(400);

    const malformed = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(malformed.status).toBe(400);

    expect(verifyPasswordSpy).not.toHaveBeenCalled();
  });
});

describe('Origin check on /api/v1/auth', () => {
  it('blocks a login from another site before the password is even checked', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: user.email, password: PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNTRUSTED_ORIGIN');
    expect(verifyPasswordSpy).not.toHaveBeenCalled();
    expect(await redis.keys('auth:*')).toEqual([]);
  });

  it('blocks Origin: null (sandboxed iframes, some redirects)', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'null')
      .send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(403);
  });

  it('allows a request with no Origin header (curl, servers)', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it('skips safe methods: GET /me works from any origin', async () => {
    const user = await createUser();
    const token = await signAccessToken({ userId: user.id, role: 'TENANT' });
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Origin', 'https://evil.example')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });
});

describe('GET /api/v1/auth/me', () => {
  it('returns the logged-in user, using the token from login', async () => {
    const user = await createUser();
    const login = await postLogin({ email: user.email, password: PASSWORD });

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: login.body.user });
    expect(res.get('Cache-Control')).toBe('no-store');
  });

  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 once the user is disabled, even with an unexpired token', async () => {
    const user = await createUser();
    const token = await signAccessToken({ userId: user.id, role: 'TENANT' });
    await prisma.user.update({ where: { id: user.id }, data: { loginEnabled: false } });

    const res = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 for a valid token whose user no longer exists', async () => {
    const token = await signAccessToken({ userId: randomUUID(), role: 'TENANT' });
    const res = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
  });
});

describe('routing', () => {
  it('keeps /health at the root, outside /api/v1', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
  });

  it('no longer serves the unversioned /auth path', async () => {
    const res = await request(app).post('/auth/login').send({});
    expect(res.status).toBe(404);
  });
});
