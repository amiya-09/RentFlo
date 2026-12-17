import { Redis } from 'ioredis';
import { coreEnv } from '../config/coreEnv.js';

export const redis = new Redis(coreEnv.REDIS_URL, {
  // Fail a command quickly when Redis is down instead of queueing it forever.
  maxRetriesPerRequest: 1,
});

// Without a listener, a connection error would crash the process as an unhandled event.
redis.on('error', (err) => {
  console.error('Redis error:', err.message);
});
