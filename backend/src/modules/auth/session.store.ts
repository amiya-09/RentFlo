import { randomUUID } from 'node:crypto';
import type { ChainableCommander, Redis } from 'ioredis';
import { redis } from '../../lib/redis.js';
import { newRandomToken, sha256Hex } from '../../lib/tokens.js';

// Refresh-token sessions in Redis (ARCHITECTURE.md §5 "Sessions").
// A "family" is one login on one device. Every refresh swaps the token for a new one in
// the same family; logout ends the family. Only SHA-256 hashes of tokens are stored, so
// a dump of Redis contains nothing a thief could send back to us.

// 30 days, sliding: every successful refresh resets the clock.
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
// A used token presented again within this window is a parallel refresh (two tabs),
// not theft. After it, reuse revokes the whole family.
export const REUSE_GRACE_MS = 10_000;

// Key names. The Lua script below builds the same names, so change both together.
const tokenKey = (tokenHash: string) => `auth:rt:${tokenHash}`;
const familyKey = (familyId: string) => `auth:fam:${familyId}`;
const userFamiliesKey = (userId: string) => `auth:user:${userId}:fams`;

// Runs atomically inside Redis: no other command can run between these lines, so two
// requests with the same token can't both see it as unused and both rotate it.
// Reads the family and user-set keys from the token record, so it isn't Redis Cluster
// safe (Cluster needs every key passed in KEYS). Fine for a single Redis instance.
const ROTATE_SCRIPT = `
-- KEYS[1] = auth:rt:<old token hash>, KEYS[2] = auth:rt:<new token hash>
-- ARGV[1] = now (ms), ARGV[2] = grace window (ms), ARGV[3] = session TTL (s)
local record = redis.call('HMGET', KEYS[1], 'familyId', 'userId', 'usedAt')
local familyId, userId, usedAt = record[1], record[2], record[3]
-- HMGET gives false for a missing key or field. A record always has both ids.
if not familyId or not userId then
  return {'INVALID'}
end

local famKey = 'auth:fam:' .. familyId
local userKey = 'auth:user:' .. userId .. ':fams'
if redis.call('EXISTS', famKey) == 0 then
  return {'REVOKED'}
end

if usedAt then
  if tonumber(ARGV[1]) - tonumber(usedAt) <= tonumber(ARGV[2]) then
    return {'RACE'}
  end
  redis.call('DEL', famKey)
  redis.call('SREM', userKey, familyId)
  return {'REUSE', userId}
end

redis.call('HSET', KEYS[1], 'usedAt', ARGV[1])
redis.call('HSET', KEYS[2], 'familyId', familyId, 'userId', userId)
redis.call('EXPIRE', KEYS[2], ARGV[3])
-- Slide the session. The user's set gets the same TTL: every family expires at most
-- 30 days after its last refresh, so the set always outlives them and logout-all can
-- still find every live family.
redis.call('EXPIRE', famKey, ARGV[3])
redis.call('EXPIRE', userKey, ARGV[3])
return {'OK', userId, familyId}
`;

// A discriminated union: `status` says which case this is, and checking it tells
// TypeScript which other fields exist. After `if (r.status === 'OK')`, r.token is a string.
export type RotateResult =
  | { status: 'OK'; userId: string; familyId: string; token: string }
  | { status: 'RACE' } // parallel refresh; nothing revoked, the client should retry
  | { status: 'REUSE'; userId: string } // old token replayed; the family was revoked
  | { status: 'INVALID' } // unknown or expired token
  | { status: 'REVOKED' }; // the session was logged out or revoked

export interface SessionStore {
  createSession(userId: string): Promise<{ token: string; familyId: string }>;
  // `now` is a parameter so tests can step past the grace window without waiting.
  rotateSession(rawToken: string, now?: number): Promise<RotateResult>;
  revokeSession(rawToken: string): Promise<void>;
  revokeAllSessions(userId: string): Promise<void>;
  // Every session but the one this token belongs to; all of them without a (known) token.
  revokeOtherSessions(userId: string, rawToken: string | undefined): Promise<void>;
}

// MULTI is not a database transaction: if one queued command fails, the others still run
// and exec() resolves with the error inside its results instead of rejecting. Check them.
async function execOrThrow(multi: ChainableCommander): Promise<void> {
  const results = await multi.exec();
  if (!results) {
    throw new Error('Redis MULTI was aborted');
  }
  for (const [err] of results) {
    if (err) throw err;
  }
}

// The Lua reply is a plain array; turn it into the typed result. With
// noUncheckedIndexedAccess, userId and familyId are `string | undefined`, so check them.
function toRotateResult(reply: string[], newToken: string): RotateResult {
  const [status, userId, familyId] = reply;
  switch (status) {
    case 'OK':
      if (userId && familyId) return { status: 'OK', userId, familyId, token: newToken };
      break;
    case 'REUSE':
      if (userId) return { status: 'REUSE', userId };
      break;
    case 'RACE':
      return { status: 'RACE' };
    case 'INVALID':
      return { status: 'INVALID' };
    case 'REVOKED':
      return { status: 'REVOKED' };
  }
  throw new Error(`Unexpected reply from the rotate script: ${JSON.stringify(reply)}`);
}

// A factory that takes the Redis client instead of importing it, so a test can give two
// stores two separate connections and make them race for real.
export function createSessionStore(client: Redis): SessionStore {
  // Registers the script as client.rotateRefreshToken(...). ioredis sends only its SHA1
  // (EVALSHA) and falls back to sending the full script once if Redis doesn't have it.
  client.defineCommand('rotateRefreshToken', { numberOfKeys: 2, lua: ROTATE_SCRIPT });

  async function revokeFamilies(userId: string, keep: string | null): Promise<void> {
    const userKey = userFamiliesKey(userId);
    const familyIds = (await client.smembers(userKey)).filter((id) => id !== keep);
    if (familyIds.length === 0) return;
    // Remove exactly the ids we read, not the whole set: a login that lands between
    // SMEMBERS and this MULTI adds a new id, and deleting the set would orphan it.
    await execOrThrow(
      client
        .multi()
        .del(...familyIds.map(familyKey))
        .srem(userKey, ...familyIds),
    );
  }

  return {
    async createSession(userId) {
      const token = newRandomToken();
      const familyId = randomUUID();
      const rtKey = tokenKey(sha256Hex(token));
      const famKey = familyKey(familyId);
      const userKey = userFamiliesKey(userId);

      // One MULTI so a key is never left behind without its expiry.
      await execOrThrow(
        client
          .multi()
          .hset(rtKey, { familyId, userId })
          .expire(rtKey, SESSION_TTL_SECONDS)
          .hset(famKey, { userId, createdAt: String(Date.now()) })
          .expire(famKey, SESSION_TTL_SECONDS)
          .sadd(userKey, familyId)
          .expire(userKey, SESSION_TTL_SECONDS),
      );
      return { token, familyId };
    },

    async rotateSession(rawToken, now = Date.now()) {
      const newToken = newRandomToken();
      const reply = await client.rotateRefreshToken(
        tokenKey(sha256Hex(rawToken)),
        tokenKey(sha256Hex(newToken)),
        String(now),
        String(REUSE_GRACE_MS),
        String(SESSION_TTL_SECONDS),
      );
      return toRotateResult(reply, newToken);
    },

    async revokeSession(rawToken) {
      const [familyId, userId] = await client.hmget(
        tokenKey(sha256Hex(rawToken)),
        'familyId',
        'userId',
      );
      if (!familyId || !userId) return; // unknown or expired token: already logged out
      // Old token records are left to expire: every rotation checks the family first.
      await execOrThrow(
        client.multi().del(familyKey(familyId)).srem(userFamiliesKey(userId), familyId),
      );
    },

    async revokeAllSessions(userId) {
      await revokeFamilies(userId, null);
    },

    // A token of somebody else's session keeps nothing: only this user's families are read.
    async revokeOtherSessions(userId, rawToken) {
      const keep =
        rawToken === undefined
          ? null
          : await client.hget(tokenKey(sha256Hex(rawToken)), 'familyId');
      await revokeFamilies(userId, keep);
    },
  };
}

// The store the app uses, on the shared connection.
export const sessionStore = createSessionStore(redis);
