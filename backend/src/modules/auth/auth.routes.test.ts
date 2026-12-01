import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken, verifyAccessToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { LOGIN_EMAIL_LIMIT, LOGIN_IP_LIMIT, LOGIN_WINDOW_SECONDS } from './loginRateLimit.js';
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

// Session keys only. Login attempts also leave rate-limit counters (auth:rl:...),
// which a failed login is supposed to create.
async function sessionKeys(): Promise<string[]> {
  const keys = await redis.keys('auth:*');
  return keys.filter((key) => !key.startsWith('auth:rl:'));
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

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

    expect(await sessionKeys()).toEqual([]); // no session for anyone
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

    expect(await sessionKeys()).toEqual([]);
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
    expect(await sessionKeys()).toEqual([]);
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

describe('login rate limiting', () => {
  const WRONG = 'not the password';

  function expectRateLimited(res: request.Response): void {
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.get('Cache-Control')).toBe('no-store');
    const retryAfter = Number(res.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(LOGIN_WINDOW_SECONDS);
  }

  it('blocks an IP after 20 attempts, before the body is even validated', async () => {
    const user = await createUser();
    // Invalid bodies are cheap (no scrypt) and still count: the IP limit runs before Zod.
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      expect((await postLogin({})).status).toBe(400);
    }

    const res = await postLogin({ email: user.email, password: PASSWORD }); // the right password
    expectRateLimited(res);
    expect(verifyPasswordSpy).not.toHaveBeenCalled();
  });

  it('never resets the IP counter on a successful login', async () => {
    const user = await createUser();
    expect((await postLogin({ email: user.email, password: PASSWORD })).status).toBe(200);
    for (let i = 1; i < LOGIN_IP_LIMIT; i++) await postLogin({});

    expectRateLimited(await postLogin({ email: user.email, password: PASSWORD }));
  });

  it('locks an email after 10 attempts, even if the 11th has the right password', async () => {
    const user = await createUser();
    for (let i = 0; i < LOGIN_EMAIL_LIMIT; i++) {
      expect((await postLogin({ email: user.email, password: WRONG })).status).toBe(401);
    }

    const res = await postLogin({ email: user.email, password: PASSWORD });
    expectRateLimited(res);
    expect(res.get('Set-Cookie')).toBeUndefined();
    expect(await sessionKeys()).toEqual([]);
  });

  it('counts every spelling of an email on one hashed key', async () => {
    await createUser({ email: 'owner@example.com', role: 'OWNER' });
    await postLogin({ email: '  Owner@Example.COM ', password: WRONG });
    await postLogin({ email: 'owner@example.com', password: WRONG });

    const keys = await redis.keys('auth:rl:login:email:*');
    expect(keys).toEqual([`auth:rl:login:email:${sha256('owner@example.com')}`]);
    expect(await redis.get(keys[0] ?? '')).toBe('2');
    // The plaintext email appears in no key.
    expect((await redis.keys('*')).join(' ')).not.toContain('owner@example.com');
  });

  it('counts unknown emails exactly like real ones', async () => {
    // Unknown email: 10 real attempts, then the 11th.
    for (let i = 0; i < LOGIN_EMAIL_LIMIT; i++) {
      expect((await postLogin({ email: 'nobody@example.com', password: WRONG })).status).toBe(401);
    }
    const unknown = await postLogin({ email: 'nobody@example.com', password: WRONG });

    // Real email already at the limit (set directly, to stay under the per-IP limit).
    const user = await createUser();
    await redis.set(`auth:rl:login:email:${sha256(user.email)}`, LOGIN_EMAIL_LIMIT, 'EX', 900);
    const real = await postLogin({ email: user.email, password: WRONG });

    expectRateLimited(unknown);
    expectRateLimited(real);
    expect(unknown.body).toEqual(real.body);
  });

  it("clears the email's count after a successful login", async () => {
    const user = await createUser();
    for (let i = 0; i < LOGIN_EMAIL_LIMIT - 1; i++) {
      await postLogin({ email: user.email, password: WRONG });
    }
    expect((await postLogin({ email: user.email, password: PASSWORD })).status).toBe(200);

    expect(await redis.exists(`auth:rl:login:email:${sha256(user.email)}`)).toBe(0);
    expect((await postLogin({ email: user.email, password: WRONG })).status).toBe(401);
  });

  // A check-then-increment limiter fails this: parallel requests all read a count below
  // the limit before any of them adds one (rateLimiter.test.ts races the limiter directly).
  it('lets exactly 10 of 15 simultaneous attempts reach the password check', async () => {
    const user = await createUser();
    const responses = await Promise.all(
      Array.from({ length: 15 }, () => postLogin({ email: user.email, password: WRONG })),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([...Array(10).fill(401), ...Array(5).fill(429)]);
    expect(verifyPasswordSpy).toHaveBeenCalledTimes(LOGIN_EMAIL_LIMIT);
  });

  it('ignores X-Forwarded-For when no proxy is trusted (TRUST_PROXY=0)', async () => {
    // A client inventing a new "IP" per request must still hit the limit.
    for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
      await postLogin({}).set('X-Forwarded-For', `198.51.100.${i}`);
    }
    expectRateLimited(await postLogin({}).set('X-Forwarded-For', '198.51.100.99'));
  });

  it('uses the address the trusted proxy reports when TRUST_PROXY=1', async () => {
    app.set('trust proxy', 1);
    try {
      for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
        await postLogin({}).set('X-Forwarded-For', '203.0.113.1');
      }
      // A different client behind the same proxy has its own counter...
      expect((await postLogin({}).set('X-Forwarded-For', '203.0.113.2')).status).toBe(400);
      // ...while the first one is blocked.
      expectRateLimited(await postLogin({}).set('X-Forwarded-For', '203.0.113.1'));
    } finally {
      app.set('trust proxy', 0); // TRUST_PROXY's default; test files run one at a time
    }
  });
});
