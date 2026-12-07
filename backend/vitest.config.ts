import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import { assertTestDatabaseUrl, assertTestRedisUrl } from './src/test/guard.js';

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
      JWT_ACCESS_SECRET: 'test-only-secret-that-is-at-least-32-chars',
      // Fixed here so the Origin tests don't depend on what .env happens to contain.
      CORS_ORIGIN: 'http://localhost:5173',
      // Fixed so the invite-link tests know the exact link to expect.
      APP_URL: 'http://localhost:5173',
      DATABASE_URL: assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']),
      REDIS_URL: assertTestRedisUrl(process.env['TEST_REDIS_URL']),
    },
  },
});
