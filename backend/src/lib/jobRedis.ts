import { Redis } from 'ioredis';
import { coreEnv } from '../config/coreEnv.js';

// Redis connections for BullMQ (the worker, src/worker.ts), separate from the API's client
// in redis.ts. Same URL and library, different retry policy:
//   - the API's client has maxRetriesPerRequest: 1, so a request fails fast when Redis is
//     down instead of hanging;
//   - BullMQ's Worker waits on Redis with blocking commands and requires
//     maxRetriesPerRequest: null (bullmq 6 throws if handed a client with any other value).
//     For the same reason it gets none of redis.ts's time limits: waiting is its job.
// A new client per call: the worker makes one for its Queue and one for its Worker.
export function createJobRedis(name: string): Redis {
  const client = new Redis(coreEnv.REDIS_URL, { maxRetriesPerRequest: null });
  // Without a listener, a connection error would crash the process as an unhandled event.
  client.on('error', (err) => {
    console.error(`Redis error (${name}):`, err.message);
  });
  return client;
}
