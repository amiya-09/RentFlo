import { describe, expect, it } from 'vitest';
import { coreEnvSchema } from './coreEnv.js';
import { envSchema } from './env.js';

const vars = {
  DATABASE_URL: 'postgresql://example/db',
  REDIS_URL: 'redis://example:6379',
  CORS_ORIGIN: 'http://localhost:5173',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
  RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(32),
};

describe('RAZORPAY_WEBHOOK_SECRET', () => {
  it('is required, with at least 32 characters', () => {
    expect(envSchema.safeParse(vars).success).toBe(true);
    for (const secret of [undefined, '', 'w'.repeat(31)]) {
      const result = envSchema.safeParse({ ...vars, RAZORPAY_WEBHOOK_SECRET: secret });
      expect(result.error?.issues.map((issue) => issue.path)).toEqual([
        ['RAZORPAY_WEBHOOK_SECRET'],
      ]);
    }
  });

  it('never reaches the worker, which loads only coreEnv', () => {
    expect(coreEnvSchema.parse(vars)).not.toHaveProperty('RAZORPAY_WEBHOOK_SECRET');
  });
});
