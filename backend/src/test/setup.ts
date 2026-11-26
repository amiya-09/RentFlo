import { afterAll, beforeEach } from 'vitest';
import { redis } from '../lib/redis.js';

// Runs inside each test file's worker, before that file's tests.

// Every test starts with an empty Redis db 1, so no test depends on another's leftovers.
beforeEach(async () => {
  // Check the database the connection actually uses, right before wiping it.
  // ioredis reads the number from the URL path (redis://host:6379/1 -> db 1).
  if (redis.options.db !== 1) {
    throw new Error(`Refusing to FLUSHDB on Redis db ${redis.options.db}; tests must use db 1.`);
  }
  await redis.flushdb();
});

// Close the shared connection, or the open socket keeps the worker from exiting.
afterAll(async () => {
  await redis.quit();
});
