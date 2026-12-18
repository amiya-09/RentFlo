import { describe, expect, it } from 'vitest';
import { createFixedWindowLimiter } from './rateLimiter.js';
import { redis } from './redis.js';

// Real test Redis (emptied before each test by src/test/setup.ts): the point is to
// prove what INCR / EXPIRE NX / TTL actually do.
const limiter = createFixedWindowLimiter(redis, { prefix: 'test:rl', limit: 3, windowSeconds: 60 });

describe('createFixedWindowLimiter', () => {
  it('allows `limit` hits, then blocks with a retry time inside the window', async () => {
    for (let i = 1; i <= 3; i++) {
      expect(await limiter.hit('k')).toEqual({ allowed: true, count: i });
    }
    const blocked = await limiter.hit('k');
    expect(blocked).toMatchObject({ allowed: false, count: 4 });
    if (blocked.allowed) throw new Error('expected a block'); // narrows for TypeScript
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it('lets exactly `limit` of many simultaneous hits through (atomic)', async () => {
    // All 15 calls start in the same tick, so a check-then-increment version sends all 15
    // reads before any increment, sees 0 every time, and lets all 15 through.
    const results = await Promise.all(Array.from({ length: 15 }, () => limiter.hit('k')));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
  });

  it('starts the window at the first hit and never extends it (EXPIRE NX)', async () => {
    await limiter.hit('k');
    await redis.expire('test:rl:k', 5); // pretend the window is nearly over

    // More hits, including blocked ones, must not push the end of the window back.
    for (let i = 0; i < 5; i++) await limiter.hit('k');

    const ttl = await redis.ttl('test:rl:k');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5);
  });

  it('reset forgets the count', async () => {
    for (let i = 0; i < 4; i++) await limiter.hit('k');
    await limiter.reset('k');
    expect(await limiter.hit('k')).toEqual({ allowed: true, count: 1 });
  });

  it('counts each key separately', async () => {
    for (let i = 0; i < 4; i++) await limiter.hit('a');
    expect(await limiter.hit('b')).toEqual({ allowed: true, count: 1 });
  });
});
