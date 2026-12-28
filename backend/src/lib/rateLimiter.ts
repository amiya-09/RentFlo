import type { Redis } from 'ioredis';

// Fixed-window rate limiting in Redis (ARCHITECTURE.md §5 "Rate limiting").
// Each key (an IP, a hashed email, ...) gets a counter that lives for one window. The
// window starts at the first hit; once it expires the count starts again from zero.

export interface FixedWindowOptions {
  prefix: string; // Redis key prefix, e.g. 'auth:rl:login:ip'
  limit: number; // hits allowed per window
  windowSeconds: number;
}

export type HitResult =
  { allowed: true; count: number } | { allowed: false; count: number; retryAfterSeconds: number };

export interface FixedWindowLimiter {
  // Counts one attempt and says whether it is within the limit.
  hit(key: string): Promise<HitResult>;
  // Forgets the key's attempts (e.g. after a successful login). Never fails: what earned it (the
  // login, the changed password) has already happened, and must not be answered with an error.
  reset(key: string): Promise<void>;
}

// A Redis that doesn't answer in time (piece 79): hit() throws, so what it guards is refused, never
// let through. The attempt may still be counted, once, and like any other it's forgotten when its
// window ends: counting and setting the expiry are one MULTI, so one can't happen alone.

// Takes the Redis client instead of importing it, like createSessionStore, so tests and
// future limiters (password reset, invites) can each build their own.
export function createFixedWindowLimiter(
  client: Redis,
  { prefix, limit, windowSeconds }: FixedWindowOptions,
): FixedWindowLimiter {
  const redisKey = (key: string) => `${prefix}:${key}`;

  return {
    async hit(key) {
      const k = redisKey(key);
      // One MULTI, so the three commands run back to back with nothing in between:
      // - INCR first, and its result is the decision. Two parallel requests can't both
      //   read "9" and both pass, as they could with GET-then-INCR.
      // - EXPIRE ... NX sets the expiry only if the key has none, so the window starts
      //   at the first hit and further hits (even blocked ones) never extend it.
      // - TTL says how long until the window ends, for Retry-After.
      const results = await client.multi().incr(k).expire(k, windowSeconds, 'NX').ttl(k).exec();
      if (!results) {
        throw new Error('Redis MULTI was aborted');
      }

      // exec() returns an array of tuples: `[error: Error | null, result: unknown]`.
      // A tuple is an array with a fixed length and a type per position, so `[err]`
      // below is always the error slot. `result` is `unknown` (each command returns
      // something different), so we narrow it with typeof before using it.
      // MULTI doesn't roll back: a failed command shows up here, not as a rejection.
      for (const [err] of results) {
        if (err) throw err;
      }
      const count = results[0]?.[1];
      const ttl = results[2]?.[1];
      if (typeof count !== 'number' || typeof ttl !== 'number') {
        throw new Error(`Unexpected reply from the rate limiter: ${JSON.stringify(results)}`);
      }

      if (count <= limit) {
        return { allowed: true, count };
      }
      // TTL is -1 (no expiry) or -2 (no key) only if something outside this code
      // touched the key; fall back to a full window rather than "retry in -1 s".
      return { allowed: false, count, retryAfterSeconds: ttl > 0 ? ttl : windowSeconds };
    },

    async reset(key) {
      try {
        await client.del(redisKey(key));
      } catch (err) {
        console.error(
          "Couldn't forget the attempts of a limit; they run out by themselves:",
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  };
}
