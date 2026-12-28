import { Redis } from 'ioredis';
import { coreEnv } from '../config/coreEnv.js';
import { REDIS_COMMAND_MS, REDIS_SILENCE_MS } from './timeLimits.js';

export const redis = new Redis(coreEnv.REDIS_URL, {
  // Fail a command quickly when Redis is down instead of queueing it forever.
  maxRetriesPerRequest: 1,
  // Connect at the first command, not on import. prisma.ts uses this client since group H, and a
  // script that only wants the database (the seed) must be able to finish: an open connection
  // keeps Node running.
  lazyConnect: true,
  // The same for a Redis that is there but doesn't answer (piece 79). A command that timed out may
  // still have run, or may run later: whoever sends one that matters must cope with that.
  commandTimeout: REDIS_COMMAND_MS,
  socketTimeout: REDIS_SILENCE_MS,
  // ioredis would send every command that has no answer yet again after reconnecting, although it
  // may have run: a refresh token swapped twice looks stolen, and a login attempt counts twice.
  // Off, such a command fails when its time is up, and the caller decides (see session.store.ts).
  autoResendUnfulfilledCommands: false,
});

// Without a listener, a connection error would crash the process as an unhandled event.
redis.on('error', (err) => {
  console.error('Redis error:', err.message);
});
