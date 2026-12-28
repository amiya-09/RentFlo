import { randomUUID } from 'node:crypto';
import { redis } from './redis.js';

// The Owner's figures, kept in Redis for a few minutes (ARCHITECTURE §4.7). Cache-aside: look in
// Redis; if it isn't there, ask Postgres and leave the answer in Redis for the next one.
//
// Clearing doesn't delete anything. Every stored answer has a version in its key, and a write
// replaces the version, so nobody looks at the old answers again and Redis drops them when their
// time is up. Deleting would leave a hole: a slow read that started before the write would store
// its old figures after the delete, and they'd stay. Here it stores them under the version it
// started with, which is dead by then.
//
// The version is random, not a counter: if Redis loses it (restarted, or out of memory), a
// counter would start again at 1 and could meet old answers still stored under 1.
//
// What if clearing fails, or Redis doesn't answer in time? The write is saved and answers success,
// and old figures can still be shown, but for 5 minutes at most, counted from the write: an answer
// is dropped 5 minutes after the moment its reading BEGAN. Figures that miss a write began before
// it, so they're gone 5 minutes after it at the latest, however slow the reading or Redis was.

const VERSION_KEY = 'analytics:version';
export const CACHE_SECONDS = 300;

const problem = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Called when a write has been committed (lib/prisma.ts), never before: until the commit, a read
// still sees the old rows, and would store them under the new version.
//
// Never throws. The write is saved, so failing the request now would tell the Owner it wasn't.
export async function clearAnalyticsCache(): Promise<void> {
  try {
    await redis.set(VERSION_KEY, randomUUID());
  } catch (err) {
    console.error(
      `Couldn't clear the analytics cache; old figures may show for up to ${CACHE_SECONDS / 60} minutes:`,
      problem(err),
    );
  }
}

// Read this BEFORE anything the answer depends on. null: Redis doesn't answer, so don't cache.
export async function analyticsVersion(): Promise<string | null> {
  try {
    const version = await redis.get(VERSION_KEY);
    if (version !== null) {
      return version;
    }
    // NX: only if there's still none, so two first readers agree on one.
    await redis.set(VERSION_KEY, randomUUID(), 'NX');
    return await redis.get(VERSION_KEY);
  } catch (err) {
    console.error('Analytics without the cache:', problem(err));
    return null;
  }
}

// The stored answer for `key` at this version, or a new one from `read`. `key` must name
// everything the answer depends on besides the database: the question, and what day it is.
export async function cached<T>(
  version: string | null,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  if (version === null) {
    return read();
  }
  const fullKey = `analytics:${version}:${key}`;
  let beganMs: number;
  try {
    const stored = await redis.get(fullKey);
    if (stored !== null) {
      // `as T` is a promise to the compiler, not a check: JSON.parse can't know the type. It
      // holds because this function is the only writer, and answers are plain JSON (no Dates).
      return JSON.parse(stored) as T;
    }
    // Redis's clock and not ours, because Redis is the one that drops the answer by it.
    const [seconds, microseconds] = await redis.time();
    beganMs = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
  } catch (err) {
    console.error('Analytics without the cache:', problem(err));
    return read();
  }
  const fresh = await read();
  try {
    // PXAT: until a moment, not for a while. Redis may get round to this command late.
    const until = beganMs + CACHE_SECONDS * 1000;
    await redis.set(fullKey, JSON.stringify(fresh), 'PXAT', until);
  } catch (err) {
    console.error("Couldn't cache analytics:", problem(err));
  }
  return fresh;
}
