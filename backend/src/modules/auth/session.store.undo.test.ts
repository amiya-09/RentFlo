import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { redis } from '../../lib/redis.js';
import { sha256Hex } from '../../lib/tokens.js';
import { createSessionStore, REUSE_GRACE_MS, type SessionStore } from './session.store.js';

// Taking a rotation back when its answer was lost (piece 79). The same with a Redis that really
// stops answering is in src/frozen/redis.frozen.ts; here the answers are lost by hand, to choose
// the order in which things reach Redis.

type Rotate = typeof redis.rotateRefreshToken;
let store: SessionStore;
let token: string;
let rotate: Rotate;

const LATER = Date.now() + REUSE_GRACE_MS + 5_000;

beforeEach(async () => {
  store = createSessionStore(redis);
  ({ token } = await store.createSession('user-1'));
  rotate = redis.rotateRefreshToken.bind(redis);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// `then` is what happens to the command itself; its answer never arrives.
function loseAnswer(then: (...args: Parameters<Rotate>) => unknown): void {
  vi.spyOn(redis, 'rotateRefreshToken').mockImplementationOnce(async (...args) => {
    await then(...args);
    throw new Error('Command timed out');
  });
}

it('ran, and is taken back: the old token goes on working, and no token is left behind', async () => {
  let newTokenKey = '';
  loseAnswer((...args) => {
    newTokenKey = args[1];
    return rotate(...args);
  });
  await expect(store.rotateSession(token)).rejects.toThrow('Command timed out');
  const again = await store.rotateSession(token, LATER);
  expect(again.status).toBe('OK');
  expect(await redis.exists(newTokenKey)).toBe(0);
});

it('runs only after it was taken back: it does nothing', async () => {
  let late: Parameters<Rotate> | undefined;
  loseAnswer((...args) => void (late = args));
  await expect(store.rotateSession(token)).rejects.toThrow();
  await vi.waitFor(async () => expect(await redis.keys('auth:undone:*')).toHaveLength(1));

  expect(await rotate(...late!)).toEqual(['INVALID']);
  expect((await store.rotateSession(token, LATER)).status).toBe('OK');
});

it('two tabs at once, both answers lost: whichever rotated is taken back', async () => {
  loseAnswer(rotate); // rotates
  loseAnswer(rotate); // RACE: the token was used a moment ago
  const both = await Promise.allSettled([store.rotateSession(token), store.rotateSession(token)]);
  expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect((await store.rotateSession(token, LATER)).status).toBe('OK');
});

it('one tab got its answer and the other did not: only the lost one is taken back', async () => {
  const won = await store.rotateSession(token);
  expect(won.status).toBe('OK');
  loseAnswer(rotate); // RACE
  await expect(store.rotateSession(token)).rejects.toThrow();
  // The old token stays used, so somebody who stole it is still found out.
  expect((await store.rotateSession(token, LATER)).status).toBe('REUSE');
});

it('a token that was really used again later still ends the session', async () => {
  expect((await store.rotateSession(token)).status).toBe('OK');
  expect((await store.rotateSession(token, LATER)).status).toBe('REUSE');
});

it('one session taken back leaves the others alone', async () => {
  const other = await store.createSession('user-1');
  loseAnswer(rotate);
  await expect(store.rotateSession(token)).rejects.toThrow();
  expect((await store.rotateSession(token, LATER)).status).toBe('OK');
  expect(await redis.exists(`auth:rt:${sha256Hex(other.token)}`)).toBe(1);
  expect((await store.rotateSession(other.token, LATER)).status).toBe('OK');
});
