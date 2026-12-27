import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import { assertTestDatabaseUrl, assertTestRedisUrl } from './src/test/guard.js';

// Every test runs in India's time zone (UTC+5:30), where the app's users are. Calendar
// dates are stored as UTC midnight; code that builds one from *local* time lands on the
// previous day here, so such a bug fails the normal tests instead of hiding on a UTC
// machine. Set before the workers start, so they inherit it; setup.ts checks it took.
process.env['TZ'] = 'Asia/Kolkata';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Once per run: reset the test database (see the file for why its env is explicit).
    globalSetup: ['src/test/globalSetup.ts'],
    // In every test file: FLUSHDB before each test, close Redis after the file.
    setupFiles: ['src/test/setup.ts'],
    // All files share one database and one Redis, so run them one at a time.
    fileParallelism: false,
    // Set before any test file loads, so config/env.ts validates these values.
    // dotenv never overrides a variable that's already set, so .env can't replace them.
    // The guards fail the whole run here if the test URLs are missing or point at dev data.
    env: {
      NODE_ENV: 'test',
      TZ: 'Asia/Kolkata',
      JWT_ACCESS_SECRET: 'test-only-secret-that-is-at-least-32-chars',
      // Fixed here so the Origin tests don't depend on what .env happens to contain.
      CORS_ORIGIN: 'http://localhost:5173',
      // Fixed so the invite-link tests know the exact link to expect.
      APP_URL: 'http://localhost:5173',
      // No test sends an email, whatever .env says (mailEnv.ts refuses under NODE_ENV=test too).
      RESEND_API_KEY: '',
      EMAIL_FROM: '',
      SEND_REAL_EMAILS: 'false',
      // Made up, so the real test keys in .env never reach a test.
      RAZORPAY_KEY_ID: 'rzp_test_madeUpForTests',
      RAZORPAY_KEY_SECRET: 'made-up-razorpay-secret',
      RAZORPAY_WEBHOOK_SECRET: 'test-only-webhook-secret-at-least-32-chars',
      CLOUDINARY_CLOUD_NAME: 'made-up-cloud',
      CLOUDINARY_API_KEY: 'made-up-cloudinary-key',
      CLOUDINARY_API_SECRET: 'made-up-cloudinary-secret',
      DATABASE_URL: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
      REDIS_URL: assertTestRedisUrl(process.env['TEST_REDIS_URL']),
    },
  },
});
