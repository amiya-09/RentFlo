import { expect, it, vi } from 'vitest';
import { createUser, PASSWORD, postLogin } from '../test/authHelpers.js';
import { api, ownerToken } from '../test/propertyHelpers.js';
import { services } from './setup.js';

// The other files shorten the limits. This one has them as they are.
vi.spyOn(console, 'error').mockImplementation(() => undefined);

async function timed<T>(work: PromiseLike<T>): Promise<[T, number]> {
  const started = performance.now();
  return [await work, performance.now() - started];
}

it('a frozen Postgres is given up after 10 seconds, a frozen Redis after 2', async () => {
  const owner = api(await ownerToken());
  await createUser({ email: 'someone@example.com' });
  expect((await owner.get('/buildings')).status).toBe(200);
  const logIn = () => postLogin({ email: 'someone@example.com', password: PASSWORD });
  expect((await logIn()).status).toBe(200);

  await Promise.all([services.postgres.freeze(), services.redis.freeze()]);
  const [[read, readMs], [login, loginMs]] = await Promise.all([
    timed(owner.get('/buildings')),
    timed(logIn()),
  ]);
  expect([read.status, login.status]).toEqual([503, 503]);
  expect(readMs).toBeGreaterThan(9_500);
  expect(readMs).toBeLessThan(12_000);
  expect(loginMs).toBeGreaterThan(1_900);
  expect(loginMs).toBeLessThan(3_000);
});
