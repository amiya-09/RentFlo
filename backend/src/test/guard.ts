// Tests wipe data: globalSetup runs `prisma migrate reset` and every test runs FLUSHDB.
// These checks make sure that can only ever happen to a *_test database and a Redis db other
// than 0, never to the dev data. `npm test` uses db 1; a second run beside it uses db 2.
// They throw instead of returning false, so a mistake stops the run.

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
  // No path means db 0, which is where dev data lives. Any other number is a test db.
  if (!/^\/[1-9][0-9]*$/.test(new URL(url).pathname)) {
    throw new Error(
      `Refusing to touch Redis "${url}": tests must use a database other than 0 (".../1").`,
    );
  }
  return url;
}
