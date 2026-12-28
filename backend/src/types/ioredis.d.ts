import type { Result } from 'ioredis';

// Module augmentation: session.store.ts registers a Lua script as a new client method
// with redis.defineCommand('rotateRefreshToken', ...), and another that undoes it. ioredis adds them at
// runtime, but TypeScript can't know about it, so we declare it here. This merges into
// ioredis's own RedisCommander interface, the same technique as req.auth in express.d.ts.
declare module 'ioredis' {
  interface RedisCommander<Context> {
    // Arguments: the three KEYS, then ARGV (Redis receives every argument as a string).
    // The reply is an array like ['OK', userId, familyId] or ['RACE'].
    rotateRefreshToken(
      oldTokenKey: string,
      newTokenKey: string,
      undoneKey: string,
      nowMs: string,
      graceMs: string,
      ttlSeconds: string,
    ): Result<string[], Context>;
    undoRefreshRotation(
      oldTokenKey: string,
      newTokenKey: string,
      undoneKey: string,
      undoneTtlSeconds: string,
    ): Result<string, Context>;
  }
}
