import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { verifyAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import {
  ALLOWED_ORIGIN,
  createUser,
  getRefreshCookie,
  PASSWORD,
  postLogin,
} from '../../test/authHelpers.js';
import { REUSE_GRACE_MS, sessionStore } from './session.store.js';

// Piece 5: refresh, logout, logout-all and re-login revoke, against the real app,
// test Postgres and Redis db 1 (emptied before each test by src/test/setup.ts).

type AuthPath = '/refresh' | '/logout' | '/logout-all';

// A browser POST from our own site, carrying the refresh cookie if we have one.
function postAuth(path: AuthPath, cookie?: string) {
  const req = request(app).post(`/api/v1/auth${path}`).set('Origin', ALLOWED_ORIGIN);
  return cookie === undefined ? req : req.set('Cookie', `rf_rt=${cookie}`);
}

// Logs in and returns what the browser would hold: the access token and the cookie value.
async function loginAs(email: string, cookie?: string) {
  const req = postLogin({ email, password: PASSWORD });
  const res = await (cookie === undefined ? req : req.set('Cookie', `rf_rt=${cookie}`));
  expect(res.status).toBe(200);
  return { accessToken: res.body.accessToken as string, cookie: getRefreshCookie(res).value };
}

// The cookie must be cleared with the same Path and flags it was set with, or the
// browser keeps it.
function expectCookieCleared(res: request.Response): void {
  const { value, attributes } = getRefreshCookie(res);
  expect(value).toBe('');
  expect(attributes).toContain('Path=/api/v1/auth');
  expect(attributes).toContain('HttpOnly');
  expect(attributes).toContain('SameSite=Strict');
  expect(attributes.find((a) => a.startsWith('Expires='))).toContain('1970');
}

function expectSessionExpired(res: request.Response): void {
  expect(res.status).toBe(401);
  expect(res.body.error.code).toBe('SESSION_EXPIRED');
  expectCookieCleared(res);
}

const familyKeys = () => redis.keys('auth:fam:*');

describe('POST /api/v1/auth/refresh', () => {
  it('returns a new access token, a new cookie and the user as Postgres has them now', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);
    await prisma.user.update({ where: { id: user.id }, data: { name: 'Renamed' } });

    const res = await postAuth('/refresh', session.cookie);

    expect(res.status).toBe(200);
    expect(res.get('Cache-Control')).toBe('no-store');
    expect(res.body.expiresIn).toBe(15 * 60);
    expect(res.body.user).toEqual({
      id: user.id,
      email: user.email,
      name: 'Renamed', // reloaded, not remembered from login
      role: 'TENANT',
    });
    await expect(verifyAccessToken(res.body.accessToken)).resolves.toEqual({
      userId: user.id,
      role: 'TENANT',
    });

    const next = getRefreshCookie(res);
    expect(next.value).not.toBe(session.cookie);
    expect(next.attributes).toContain('Path=/api/v1/auth');
    expect(next.attributes).toContain('HttpOnly');
    expect(next.attributes).toContain('SameSite=Strict');
    expect(next.attributes).toContain('Max-Age=2592000');
    expect((await postAuth('/refresh', next.value)).status).toBe(200);
  });

  it('answers a missing or unknown cookie with 401 SESSION_EXPIRED and clears it', async () => {
    expectSessionExpired(await postAuth('/refresh'));
    expectSessionExpired(await postAuth('/refresh', 'not-a-real-token'));
  });

  it('treats a "j:" JSON cookie (an object after cookie-parser) as no cookie', async () => {
    // cookie-parser turns a value of j:<valid JSON> into the parsed value, so req.cookies
    // holds { a: 1 } here, not a string. Encoded the way a browser would send it.
    const res = await postAuth('/refresh', encodeURIComponent('j:{"a":1}'));
    expectSessionExpired(res);
  });

  it('treats an expired session family as ended', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);
    // What Redis does when the family's 30-day TTL runs out.
    await redis.del(...(await familyKeys()));

    expectSessionExpired(await postAuth('/refresh', session.cookie));
  });

  it('revokes the whole family when an old cookie is replayed after the grace window', async () => {
    const user = await createUser();
    const first = await loginAs(user.email);
    const second = getRefreshCookie(await postAuth('/refresh', first.cookie)).value;

    // Move the clock past the 10-second window: now the old cookie looks stolen.
    const later = Date.now() + REUSE_GRACE_MS + 1_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expectSessionExpired(await postAuth('/refresh', first.cookie));
      // The legitimate holder's newer cookie is dead too: the family is gone.
      expectSessionExpired(await postAuth('/refresh', second));
    } finally {
      clock.mockRestore();
    }
  });

  it('lets one of two simultaneous refreshes win and answers the other 409', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);

    // Two tabs, same cookie, same moment.
    const responses = await Promise.all([
      postAuth('/refresh', session.cookie),
      postAuth('/refresh', session.cookie),
    ]);
    const winner = responses.find((r) => r.status === 200);
    const loser = responses.find((r) => r.status === 409);
    if (!winner || !loser)
      throw new Error(`expected 200 + 409, got ${responses.map((r) => r.status)}`);

    expect(loser.body.error.code).toBe('REFRESH_CONFLICT');
    // The loser must not touch the cookie: the jar now holds the winner's new token.
    expect(loser.get('Set-Cookie')).toBeUndefined();
    // Nothing was revoked: the winner's token works.
    expect((await postAuth('/refresh', getRefreshCookie(winner).value)).status).toBe(200);
  });

  it('ends the session if the user was disabled after logging in', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);
    await prisma.user.update({ where: { id: user.id }, data: { loginEnabled: false } });

    expectSessionExpired(await postAuth('/refresh', session.cookie));
    expect(await familyKeys()).toEqual([]); // revoked, not just refused
  });

  it('ends a session whose user no longer exists', async () => {
    const { token } = await sessionStore.createSession(randomUUID());

    expectSessionExpired(await postAuth('/refresh', token));
    expect(await familyKeys()).toEqual([]);
  });
});

describe('Origin check on the new routes', () => {
  // it.each runs the same test once per value: three tests, one per route.
  it.each<AuthPath>(['/refresh', '/logout', '/logout-all'])(
    'blocks POST %s from another site before it does anything',
    async (path) => {
      const user = await createUser();
      const session = await loginAs(user.email);

      const res = await request(app)
        .post(`/api/v1/auth${path}`)
        .set('Origin', 'https://evil.example')
        .set('Cookie', `rf_rt=${session.cookie}`)
        .set('Authorization', `Bearer ${session.accessToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('UNTRUSTED_ORIGIN');
      // Not revoked and not rotated: the original cookie still refreshes cleanly (a
      // rotated one would get 409, a revoked one 401).
      expect((await postAuth('/refresh', session.cookie)).status).toBe(200);
    },
  );
});

describe('POST /api/v1/auth/logout', () => {
  it('ends this session with just the cookie (no access token needed)', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);

    const res = await postAuth('/logout', session.cookie);

    expect(res.status).toBe(204);
    expectCookieCleared(res);
    expect(await familyKeys()).toEqual([]);
    expectSessionExpired(await postAuth('/refresh', session.cookie));
  });

  it('returns 204 without a cookie or with an unknown one', async () => {
    const none = await postAuth('/logout');
    expect(none.status).toBe(204);
    expectCookieCleared(none);

    expect((await postAuth('/logout', 'not-a-real-token')).status).toBe(204);
  });

  it('leaves the same user’s other devices logged in', async () => {
    const user = await createUser();
    const laptop = await loginAs(user.email);
    const phone = await loginAs(user.email);

    await postAuth('/logout', laptop.cookie);

    expect((await postAuth('/refresh', phone.cookie)).status).toBe(200);
  });
});

describe('POST /api/v1/auth/logout-all', () => {
  it('needs an access token', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);

    const res = await postAuth('/logout-all', session.cookie);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(await prisma.auditLog.count()).toBe(0);
    expect((await postAuth('/refresh', session.cookie)).status).toBe(200);
  });

  it("ends every one of the user's sessions and no one else's", async () => {
    const user = await createUser();
    const other = await createUser();
    const laptop = await loginAs(user.email);
    const phone = await loginAs(user.email);
    const tablet = await loginAs(user.email);
    const otherSession = await loginAs(other.email);
    // The phone refreshed just before: its newest cookie must die too.
    const phoneNow = getRefreshCookie(await postAuth('/refresh', phone.cookie)).value;

    const res = await postAuth('/logout-all', laptop.cookie).set(
      'Authorization',
      `Bearer ${laptop.accessToken}`,
    );

    expect(res.status).toBe(204);
    expectCookieCleared(res);
    for (const cookie of [laptop.cookie, phoneNow, tablet.cookie]) {
      expectSessionExpired(await postAuth('/refresh', cookie));
    }
    expect(await redis.smembers(`auth:user:${user.id}:fams`)).toEqual([]);
    expect((await postAuth('/refresh', otherSession.cookie)).status).toBe(200);
  });

  it('writes one LOGOUT_ALL audit row', async () => {
    const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
    const session = await loginAs(owner.email);

    await postAuth('/logout-all').set('Authorization', `Bearer ${session.accessToken}`);

    const rows = await prisma.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'OWNER',
      actorUserId: owner.id,
      action: 'LOGOUT_ALL',
      entityType: 'USER',
      entityId: owner.id,
      before: null,
      after: null,
    });
    // Normalised like the rate limiter's key: never the "::ffff:" form.
    expect(['127.0.0.1', '::1']).toContain(rows[0]?.ip);
  });

  it('keeps no audit row if revoking the sessions fails', async () => {
    const user = await createUser();
    const session = await loginAs(user.email);
    const revokeAll = vi
      .spyOn(sessionStore, 'revokeAllSessions')
      .mockRejectedValueOnce(new Error('Redis is down'));
    try {
      const res = await postAuth('/logout-all').set(
        'Authorization',
        `Bearer ${session.accessToken}`,
      );
      expect(res.status).toBe(500);
    } finally {
      revokeAll.mockRestore();
    }

    // The row was inserted, then rolled back with the transaction.
    expect(await prisma.auditLog.count()).toBe(0);
    expect((await postAuth('/refresh', session.cookie)).status).toBe(200);
  });
});

describe('re-login on a browser that still has a refresh cookie', () => {
  it('ends the old session before starting the new one', async () => {
    const user = await createUser();
    const old = await loginAs(user.email);

    const fresh = await loginAs(user.email, old.cookie);

    expectSessionExpired(await postAuth('/refresh', old.cookie));
    expect((await postAuth('/refresh', fresh.cookie)).status).toBe(200);
    expect(await redis.smembers(`auth:user:${user.id}:fams`)).toHaveLength(1);
  });

  it('logs in normally when the old cookie is unknown', async () => {
    const user = await createUser();
    await loginAs(user.email, 'not-a-real-token');
  });

  it('keeps the old session if the new login fails', async () => {
    const user = await createUser();
    const old = await loginAs(user.email);

    const res = await postLogin({ email: user.email, password: 'not the password' }).set(
      'Cookie',
      `rf_rt=${old.cookie}`,
    );

    expect(res.status).toBe(401);
    expect((await postAuth('/refresh', old.cookie)).status).toBe(200);
  });

  it("ends the previous user's session when someone else logs in on the same browser", async () => {
    const first = await createUser();
    const second = await createUser();
    const firstSession = await loginAs(first.email);

    await loginAs(second.email, firstSession.cookie);

    expectSessionExpired(await postAuth('/refresh', firstSession.cookie));
    expect(await redis.smembers(`auth:user:${first.id}:fams`)).toEqual([]);
  });
});
