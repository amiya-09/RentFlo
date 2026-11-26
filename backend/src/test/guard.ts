// Tests wipe data: globalSetup runs `prisma migrate reset` and every test runs FLUSHDB.
// These checks make sure that can only ever happen to the test database and Redis db 1,
// never to the dev data. They throw instead of returning false, so a mistake stops the run.

// Returns the URL unchanged so callers can write `const url = assertTestDatabaseUrl(...)`.
export function assertTestDatabaseUrl(url: string | undefined): string {
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set. Add it to backend/.env (see .env.example).');
  }
  // Check the database name itself, not the whole string: a URL like
  // ".../rentflo?schema=x_test" ends in "_test" but would still point at the dev database.
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to touch database "${databaseName}": test databases must end in "_test".`,
    );
  }
  return url;
}

export function assertTestRedisUrl(url: string | undefined): string {
  if (!url) {
    throw new Error('TEST_REDIS_URL is not set. Add it to backend/.env (see .env.example).');
  }
  // In a Redis URL the path is the database number: redis://host:6379/1 means db 1.
  // No path means db 0, which is where dev data lives.
  if (new URL(url).pathname !== '/1') {
    throw new Error(`Refusing to touch Redis "${url}": tests must use database 1 (".../1").`);
  }
  return url;
}
