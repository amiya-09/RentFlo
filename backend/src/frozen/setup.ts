import { afterAll } from 'vitest';
import { startServices } from './services.js';

// Runs in each test file before anything of it is imported, so the app connects to this file's own
// containers. The addresses can't be in the config: they aren't known until the containers run.
export const services = await startServices();
process.env['DATABASE_URL'] = services.databaseUrl;
process.env['REDIS_URL'] = services.redisUrl;

afterAll(async () => {
  services.toPostgres.close();
  services.toRedis.close();
  await Promise.all([services.postgres.stop(), services.redis.stop()]);
});
