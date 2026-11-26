import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { assertTestDatabaseUrl } from './guard.js';

// Runs once per `npm test`, in Vitest's main process, before any test file.
// Gives the test database a clean schema by dropping everything and re-applying migrations.
export default function setup(): void {
  // prisma.config.ts loads .env, whose DATABASE_URL is the DEV database. dotenv never
  // overrides a variable that is already set, so setting DATABASE_URL in the child's env
  // is what makes Prisma use the test database. We don't rely on Vitest's test.env here:
  // whether it reaches this process is an implementation detail, and getting it wrong
  // would wipe dev data.
  const childEnv = { ...process.env, DATABASE_URL: process.env['TEST_DATABASE_URL'] };

  // Check the exact value the child process will see, immediately before the reset.
  assertTestDatabaseUrl(childEnv.DATABASE_URL);

  // Creates rentflo_test if it doesn't exist, then drops all tables and re-runs migrations.
  execFileSync('npx', ['prisma', 'migrate', 'reset', '--force'], {
    env: childEnv,
    stdio: 'inherit',
  });
}
