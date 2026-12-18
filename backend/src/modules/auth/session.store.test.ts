import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../../config/env.js';
import { redis } from '../../lib/redis.js';
import {
  createSessionStore,
  REUSE_GRACE_MS,
  SESSION_TTL_SECONDS,
  sessionStore as store,
  type RotateResult,
} from './session.store.js';

// These run against the real test Redis (src/test/setup.ts empties it before each test),
// because the point is to prove what Redis actually does: TTLs, atomicity, MULTI.

// Asserts the result is OK and narrows it, so the caller can use .token without checks.
function expectOk(result: RotateResult): Extract<RotateResult, { status: 'OK' }> {
  if (result.status !== 'OK') {
    throw new Error(`Expected OK, got ${result.status}`);
  }
  return result;
}

// TTLs count down in whole seconds, so "about 30 days" allows a few seconds of drift.
function expectAboutThirtyDays(ttl: number): void {
  expect(ttl).toBeGreaterThan(SESSION_TTL_SECONDS - 5);
  expect(ttl).toBeLessThanOrEqual(SESSION_TTL_SECONDS);
}

describe('createSession', () => {
  it('stores only the hash: the raw token appears in no key or value', async () => {
    const userId = randomUUID();
    const { token } = await store.createSession(userId);

    const keys = await redis.keys('*');
    expect(keys).toHaveLength(3); // token record, family, user's set
    for (const key of keys) {
      expect(key).not.toContain(token);
      const type = await redis.type(key);
      const values = type === 'hash' ? await redis.hvals(key) : await redis.smembers(key);
      expect(values.join(' ')).not.toContain(token);
    }
  });

  it('gives the family, the token record and the user set a 30-day expiry', async () => {
    const userId = randomUUID();
    const { familyId } = await store.createSession(userId);

    expectAboutThirtyDays(await redis.ttl(`auth:fam:${familyId}`));
    expectAboutThirtyDays(await redis.ttl(`auth:user:${userId}:fams`));
    const [rtKey] = await redis.keys('auth:rt:*');
    expectAboutThirtyDays(await redis.ttl(rtKey ?? ''));
  });
});

describe('rotateSession', () => {
  it('swaps the token for a new one in the same family, which also works', async () => {
    const userId = randomUUID();
    const { token, familyId } = await store.createSession(userId);

    const first = expectOk(await store.rotateSession(token));
    expect(first).toMatchObject({ userId, familyId });
    expect(first.token).not.toBe(token);

    const second = expectOk(await store.rotateSession(first.token));
    expect(second.familyId).toBe(familyId);
  });

  it('slides the family and the user set back to 30 days', async () => {
    const userId = randomUUID();
    const { token, familyId } = await store.createSession(userId);
    // Pretend the session is nearly expired.
    await redis.expire(`auth:fam:${familyId}`, 60);
    await redis.expire(`auth:user:${userId}:fams`, 60);

    expectOk(await store.rotateSession(token));

    expectAboutThirtyDays(await redis.ttl(`auth:fam:${familyId}`));
    // Without this, a session refreshed daily would outlive the set after 30 days,
    // and logout-all could no longer find it.
    expectAboutThirtyDays(await redis.ttl(`auth:user:${userId}:fams`));
  });

  it('returns INVALID for an unknown token', async () => {
    expect(await store.rotateSession('not-a-real-token')).toEqual({ status: 'INVALID' });
  });

  it('returns REVOKED once the session has been logged out', async () => {
    const { token } = await store.createSession(randomUUID());
    await store.revokeSession(token);
    expect(await store.rotateSession(token)).toEqual({ status: 'REVOKED' });
  });

  it('treats reuse within the grace window as a race and keeps the session alive', async () => {
    const { token } = await store.createSession(randomUUID());
    const now = Date.now();
    const next = expectOk(await store.rotateSession(token, now));

    expect(await store.rotateSession(token, now + REUSE_GRACE_MS)).toEqual({ status: 'RACE' });
    expectOk(await store.rotateSession(next.token, now + REUSE_GRACE_MS));
  });

  it('treats reuse after the grace window as theft and revokes the whole family', async () => {
    const userId = randomUUID();
    const { token, familyId } = await store.createSession(userId);
    const now = Date.now();
    const next = expectOk(await store.rotateSession(token, now));

    const reuse = await store.rotateSession(token, now + REUSE_GRACE_MS + 1_000);
    expect(reuse).toEqual({ status: 'REUSE', userId });

    // The token the "real" holder got is dead too, and the family is gone everywhere.
    expect(await store.rotateSession(next.token)).toEqual({ status: 'REVOKED' });
    expect(await redis.exists(`auth:fam:${familyId}`)).toBe(0);
    expect(await redis.sismember(`auth:user:${userId}:fams`, familyId)).toBe(0);
  });
});

describe('rotateSession under a real race', () => {
  // Two separate connections, like two API requests arriving at once. Each store sends its
  // script on its own socket, so the only thing serialising them is Redis itself.
  const connectionA = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
  const connectionB = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
  const storeA = createSessionStore(connectionA);
  const storeB = createSessionStore(connectionB);

  afterAll(async () => {
    await Promise.all([connectionA.quit(), connectionB.quit()]);
  });

  it('lets exactly one of two simultaneous rotations win', async () => {
    // Make sure both sockets are connected, so neither request waits on a handshake.
    await Promise.all([connectionA.ping(), connectionB.ping()]);
    // The same test db as the shared connection, which setup.ts has checked isn't db 0.
    expect(connectionA.options.db).toBe(redis.options.db);
    expect(connectionB.options.db).toBe(redis.options.db);

    // Repeat to give a non-atomic implementation many chances to interleave.
    for (let i = 0; i < 25; i++) {
      const { token } = await store.createSession(randomUUID());
      const results = await Promise.all([storeA.rotateSession(token), storeB.rotateSession(token)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual(['OK', 'RACE']);
    }
  });
});

describe('revokeSession', () => {
  it('ends only that device, leaving the user’s other sessions working', async () => {
    const userId = randomUUID();
    const phone = await store.createSession(userId);
    const laptop = await store.createSession(userId);

    await store.revokeSession(phone.token);

    expect(await store.rotateSession(phone.token)).toEqual({ status: 'REVOKED' });
    expectOk(await store.rotateSession(laptop.token));
    expect(await redis.smembers(`auth:user:${userId}:fams`)).toEqual([laptop.familyId]);
  });

  it('does nothing for an unknown token', async () => {
    await expect(store.revokeSession('not-a-real-token')).resolves.toBeUndefined();
  });
});

describe('revokeAllSessions', () => {
  it('ends every session of that user and no one else’s', async () => {
    const alice = randomUUID();
    const bob = randomUUID();
    const alicePhone = await store.createSession(alice);
    const aliceLaptop = await store.createSession(alice);
    const bobPhone = await store.createSession(bob);

    await store.revokeAllSessions(alice);

    expect(await store.rotateSession(alicePhone.token)).toEqual({ status: 'REVOKED' });
    expect(await store.rotateSession(aliceLaptop.token)).toEqual({ status: 'REVOKED' });
    expectOk(await store.rotateSession(bobPhone.token));
    expect(await redis.exists(`auth:user:${alice}:fams`)).toBe(0);
  });

  it('does nothing for a user with no sessions', async () => {
    await expect(store.revokeAllSessions(randomUUID())).resolves.toBeUndefined();
  });
});
