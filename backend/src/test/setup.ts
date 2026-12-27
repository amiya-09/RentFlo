import { afterAll, beforeEach, vi } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';

// Runs inside each test file's worker, before that file's tests.

// Setting a password asks Have I Been Pwned whether it's a known one (lib/breachedPassword.ts). No
// test may call the internet, so here every password is fine, unless a test says otherwise.
vi.mock('../lib/breachedPassword.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/breachedPassword.js')>();
  return { ...real, refuseBreachedPassword: vi.fn(async () => {}) };
});

// vitest.config.ts sets TZ=Asia/Kolkata. IST is UTC+5:30 all year (no daylight saving), so
// getTimezoneOffset() is -330 minutes; anything else means the setting didn't reach us.
if (new Date().getTimezoneOffset() !== -330) {
  throw new Error('Tests must run with TZ=Asia/Kolkata (see vitest.config.ts).');
}

// Every app table, i.e. everything Prisma created except its own migration history.
// Read from Postgres rather than listed by hand, so new models are emptied too.
// The names come from the database catalog, not from user input.
let tableNames: string[] | undefined;

async function emptyTestDatabase(): Promise<void> {
  // $queryRaw<T> is generic: the type parameter says what shape each row has, since
  // Prisma can't know the shape of hand-written SQL.
  const [row] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  // Check the database the connection actually uses, right before wiping it.
  if (!row?.db.endsWith('_test')) {
    throw new Error(
      `Refusing to TRUNCATE database "${row?.db}"; tests must use a *_test database.`,
    );
  }

  tableNames ??= (
    await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
  ).map((t) => t.tablename);
  if (tableNames.length === 0) return;

  // One statement for every table, so foreign keys between them don't matter.
  // Table names can't be query parameters, hence $executeRawUnsafe; each name is quoted.
  const list = tableNames.map((name) => `"${name}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY`);
}

// Every test starts with an empty test database and an empty test Redis db, so no test
// depends on another's leftovers.
beforeEach(async () => {
  // ioredis reads the number from the URL path (redis://host:6379/1 -> db 1).
  // Checked again on the live connection, as the database name is above: never db 0.
  if (redis.options.db === undefined || redis.options.db < 1) {
    throw new Error(
      `Refusing to FLUSHDB on Redis db ${redis.options.db}; tests must not use db 0.`,
    );
  }
  await Promise.all([redis.flushdb(), emptyTestDatabase()]);
});

// Close the shared connections, or the open sockets keep the worker from exiting.
afterAll(async () => {
  await Promise.all([redis.quit(), prisma.$disconnect()]);
});
