import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from '../../app.js';
import { redis } from '../../lib/redis.js';
import { ALLOWED_ORIGIN, createUser, PASSWORD } from '../../test/authHelpers.js';
import { LOGIN_EMAIL_LIMIT, LOGIN_EMAIL_TOTAL_LIMIT, LOGIN_IP_LIMIT } from './loginRateLimit.js';

// Wrong passwords from one address block that address, not the account (group E). TRUST_PROXY is
// switched on here so each request can come from an address of its choice.

// The braces matter: app.set() returns the app, and Vitest would run a returned function as cleanup.
beforeAll(() => {
  app.set('trust proxy', 1);
});
afterAll(() => {
  app.set('trust proxy', 0);
});

function login(email: string, password: string, ip: string) {
  return request(app)
    .post('/api/v1/auth/login')
    .set('Origin', ALLOWED_ORIGIN)
    .set('X-Forwarded-For', ip)
    .send({ email, password });
}

it("a stranger can't lock the Owner out", async () => {
  await createUser({ email: 'owner@example.com', role: 'OWNER' });
  for (let i = 0; i < LOGIN_EMAIL_LIMIT; i += 1) {
    expect((await login('owner@example.com', 'wrong', '203.0.113.1')).status).toBe(401);
  }
  expect((await login('owner@example.com', PASSWORD, '203.0.113.1')).status).toBe(429);
  expect((await login('owner@example.com', PASSWORD, '198.51.100.9')).status).toBe(200);
});

it('refused tries from one address add nothing to the total', async () => {
  for (let i = 0; i < LOGIN_EMAIL_LIMIT + 5; i += 1) {
    await login('owner@example.com', 'wrong', '203.0.113.1');
  }
  const [key] = await redis.keys('auth:rl:login:email:*');
  expect(await redis.get(key!)).toBe(String(LOGIN_EMAIL_LIMIT));
});

it('guesses from many addresses stop at the total', async () => {
  await createUser({ email: 'owner@example.com', role: 'OWNER' });
  expect((await login('owner@example.com', 'wrong', '203.0.113.1')).status).toBe(401);
  const [key] = await redis.keys('auth:rl:login:email:*');
  await redis.set(key!, LOGIN_EMAIL_TOTAL_LIMIT - 1, 'EX', 900);
  expect((await login('owner@example.com', 'wrong', '203.0.113.2')).status).toBe(401);
  expect((await login('owner@example.com', PASSWORD, '203.0.113.3')).status).toBe(429);
});

it('one IPv6 network counts as one address, its neighbour as another', async () => {
  // This limit counts before the body is read, so an empty password (400) is enough, and quick.
  for (let i = 0; i < LOGIN_IP_LIMIT; i += 1) {
    expect((await login('x@example.com', '', `2001:db8:1:2::${i + 1}`)).status).toBe(400);
  }
  expect((await login('x@example.com', '', '2001:db8:1:2:ffff::1')).status).toBe(429);
  expect((await login('x@example.com', '', '2001:db8:1:3::1')).status).toBe(400);
});
