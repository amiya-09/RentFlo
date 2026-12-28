import { defineConfig } from 'vitest/config';

// npm run test:frozen: what happens when Postgres or Redis stops answering without hanging up, or
// answers and the answer is lost (piece 79). Apart from `npm test`, because each file here starts
// its own Postgres and Redis containers (src/frozen/services.ts) and freezes them. It never uses
// the test or dev ones, and never reads .env. Docker must be running.
process.env['TZ'] = 'Asia/Kolkata';

export default defineConfig({
  test: {
    include: ['src/frozen/**/*.frozen.ts'],
    setupFiles: ['src/frozen/setup.ts'],
    testTimeout: 40_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      TZ: 'Asia/Kolkata',
      // Nothing from .env: dotenv reads an empty file instead.
      DOTENV_CONFIG_PATH: '/dev/null',
      JWT_ACCESS_SECRET: 'test-only-secret-that-is-at-least-32-chars',
      CORS_ORIGIN: 'http://localhost:5173',
      APP_URL: 'http://localhost:5173',
      RESEND_API_KEY: '',
      EMAIL_FROM: '',
      SEND_REAL_EMAILS: 'false',
      RAZORPAY_KEY_ID: 'rzp_test_madeUpForTests',
      RAZORPAY_KEY_SECRET: 'made-up-razorpay-secret',
      RAZORPAY_WEBHOOK_SECRET: 'test-only-webhook-secret-at-least-32-chars',
      CLOUDINARY_CLOUD_NAME: 'made-up-cloud',
      CLOUDINARY_API_KEY: 'made-up-cloudinary-key',
      CLOUDINARY_API_SECRET: 'made-up-cloudinary-secret',
    },
  },
});
