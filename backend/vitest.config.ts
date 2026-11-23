import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Set before any test file loads, so config/env.ts validates these values.
    // dotenv never overrides a variable that's already set, so .env can't replace them.
    // The remaining variables (DATABASE_URL, ...) still come from .env for now; piece 2
    // points tests at a separate rentflo_test database and Redis db 1.
    env: {
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: 'test-only-secret-that-is-at-least-32-chars',
    },
  },
});
