import { z } from 'zod';
import { loadEnv } from './coreEnv.js';

// Razorpay's API keys (piece 32a). In their own file rather than env.ts, because the worker
// needs them too (the reconciliation poll, piece 34) and must never load the JWT secret.
// server.ts imports this file, so a missing or live key stops the API at startup, not at a
// tenant's first payment.

export const razorpayEnvSchema = z.object({
  // Only test keys, in every environment: RentFlo never moves real money. An allowlist: a
  // format we don't know is refused too, not only rzp_live_.
  RAZORPAY_KEY_ID: z
    .string()
    .regex(
      /^rzp_test_[A-Za-z0-9]+$/,
      'Must be a test key (rzp_test_…). RentFlo never uses live keys.',
    ),
  RAZORPAY_KEY_SECRET: z.string().min(1, 'Must be set (shown once, when the key is generated)'),
});

export const razorpayEnv = loadEnv(razorpayEnvSchema);
