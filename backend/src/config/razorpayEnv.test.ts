import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { razorpayEnvSchema } from './razorpayEnv.js';

const secret = { RAZORPAY_KEY_SECRET: 'some-secret' };

// What loadEnv prints before it exits, or null when the variables are fine.
function problem(vars: Record<string, string>): string | null {
  const result = razorpayEnvSchema.safeParse(vars);
  return result.success ? null : z.prettifyError(result.error);
}

describe('razorpayEnvSchema', () => {
  it('accepts a test key, and keeps nothing else', () => {
    const keys = { RAZORPAY_KEY_ID: 'rzp_test_AbC123', ...secret };
    expect(razorpayEnvSchema.parse({ ...keys, JWT_ACCESS_SECRET: 'x' })).toEqual(keys);
  });

  it('refuses a live key, without printing it', () => {
    const message = problem({ RAZORPAY_KEY_ID: 'rzp_live_AbC123', ...secret });
    expect(message).toContain('Must be a test key (rzp_test_…). RentFlo never uses live keys.');
    expect(message).toContain('RAZORPAY_KEY_ID');
    expect(message).not.toContain('AbC123');
  });

  // Nothing about the rule looks at NODE_ENV. The smoke test of group I starts the production
  // image with a live key and sees both processes refuse.
  it('refuses a live key in production as well', () => {
    const vars = { NODE_ENV: 'production', RAZORPAY_KEY_ID: 'rzp_live_AbC123', ...secret };
    expect(problem(vars)).toContain('RentFlo never uses live keys');
    expect(problem({ ...vars, RAZORPAY_KEY_ID: 'rzp_test_AbC123' })).toBeNull();
  });

  it.each(['', 'rzp_test_', 'rzp_other_AbC123', ' rzp_test_AbC123', 'rzp_live_rzp_test_AbC123'])(
    'refuses %j as a key id',
    (id) => {
      expect(problem({ RAZORPAY_KEY_ID: id, ...secret })).toContain('Must be a test key');
    },
  );

  it('refuses a missing key or secret', () => {
    expect(problem(secret)).toContain('RAZORPAY_KEY_ID');
    const id = { RAZORPAY_KEY_ID: 'rzp_test_AbC123' };
    expect(problem(id)).toContain('RAZORPAY_KEY_SECRET');
    expect(problem({ ...id, RAZORPAY_KEY_SECRET: '' })).toContain('Must be set');
  });
});
