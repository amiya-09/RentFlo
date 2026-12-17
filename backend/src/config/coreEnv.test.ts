import { describe, expect, it } from 'vitest';
import { coreEnvSchema } from './coreEnv.js';

// The worker (piece 23) loads only coreEnv, so it must start with just these variables:
// no JWT secret, CORS origin or app URL.
describe('coreEnvSchema', () => {
  it('needs only DATABASE_URL and REDIS_URL, and keeps nothing else', () => {
    const parsed = coreEnvSchema.parse({
      DATABASE_URL: 'postgresql://example/db',
      REDIS_URL: 'redis://example:6379',
      JWT_ACCESS_SECRET: 'not-for-the-worker',
    });
    expect(parsed).toEqual({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://example/db',
      REDIS_URL: 'redis://example:6379',
    });
  });

  it('refuses a missing database or Redis URL', () => {
    expect(coreEnvSchema.safeParse({ REDIS_URL: 'redis://example:6379' }).success).toBe(false);
    expect(coreEnvSchema.safeParse({ DATABASE_URL: 'postgresql://example/db' }).success).toBe(
      false,
    );
  });
});
