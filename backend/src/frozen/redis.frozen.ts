import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { moneyWorld, summaryOf } from '../test/analyticsHelpers.js';
import {
  ALLOWED_ORIGIN,
  createUser,
  getRefreshCookie,
  PASSWORD,
  postLogin,
} from '../test/authHelpers.js';
import { REUSE_GRACE_MS } from '../modules/auth/session.store.js';
import { services } from './setup.js';

vi.mock('../lib/timeLimits.js', () => ({
  DB_CONNECT_MS: 600,
  DB_QUERY_MS: 800,
  REDIS_COMMAND_MS: 300,
  REDIS_SILENCE_MS: 900,
}));

const { toPostgres, toRedis } = services;
const frozenRedis = services.redis;
const EMAIL = 'someone@example.com';
vi.spyOn(console, 'error').mockImplementation(() => undefined);

beforeAll(async () => {
  await createUser({ email: EMAIL });
});

beforeEach(() => redisAnswers(() => redis.flushdb()));

afterEach(async () => {
  vi.useRealTimers();
  await frozenRedis.thaw();
});

// Once Redis is back, the app's connection needs a moment.
async function redisAnswers<T>(work: () => Promise<T>): Promise<T> {
  return vi.waitFor(work, { timeout: 5_000, interval: 100 });
}

const auth = (path: string, cookie: string) =>
  request(app)
    .post(`/api/v1/auth/${path}`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', `rf_rt=${cookie}`);
const refresh = (cookie: string) => auth('refresh', cookie);

async function logIn(): Promise<string> {
  const res = await postLogin({ email: EMAIL, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return getRefreshCookie(res).value;
}

// Past the time in which the old cookie counts as "two tabs at once". Only the clock moves.
function laterThanGrace(): void {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + REUSE_GRACE_MS + 5_000 });
}

const sessions = () => redis.keys('auth:fam:*');

describe('a refresh whose answer was lost is not mistaken for a stolen cookie', () => {
  let phone: string; // another session of the same person
  let cookie: string;

  beforeEach(async () => {
    phone = await logIn();
    // The first refresh teaches Redis the script; the ones below send only its name.
    cookie = getRefreshCookie(await refresh(await logIn())).value;
  });

  async function expectBothSessionsAlive(): Promise<void> {
    laterThanGrace();
    const res = await redisAnswers(async () => {
      const answer = await refresh(cookie);
      expect(answer.status).not.toBe(503);
      return answer;
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await sessions()).toHaveLength(2);
    expect((await refresh(phone)).status).toBe(200);
    // And the check for stolen cookies still works: the old one, used again later, ends it.
    vi.setSystemTime(Date.now() + REUSE_GRACE_MS + 5_000);
    expect((await refresh(cookie)).body.error.code).toBe('SESSION_EXPIRED');
    expect((await refresh(getRefreshCookie(res).value)).body.error.code).toBe('SESSION_EXPIRED');
    expect(await sessions()).toHaveLength(1);
  }

  it.each(['silent', 'cut', 'dropped'] as const)('Redis did it, or not: %s', async (how) => {
    toRedis.lose('evalsha', how);
    const res = await refresh(cookie);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVER_BUSY');
    expect(res.headers['set-cookie']).toBeUndefined();
    await expectBothSessionsAlive();
  });

  it('Redis froze, and did it when it came back', async () => {
    await frozenRedis.freeze();
    expect((await refresh(cookie)).status).toBe(503);
    await sleep(1_500); // the app gives this connection up and tries new ones
    await frozenRedis.thaw();
    await expectBothSessionsAlive();
  });

  it('two tabs at once', async () => {
    await frozenRedis.freeze();
    const both = await Promise.all([refresh(cookie), refresh(cookie)]);
    expect(both.map((res) => res.status)).toEqual([503, 503]);
    await frozenRedis.thaw();
    await expectBothSessionsAlive();
  });

  it('Redis answered, but Postgres did not', async () => {
    toPostgres.lose('SELECT', 'dropped');
    expect((await refresh(cookie)).status).toBe(503);
    await expectBothSessionsAlive();
  });
});

describe('logout', () => {
  it('ended, but the answer was lost: says it cannot tell, and pressing again works', async () => {
    const other = await logIn();
    const cookie = await logIn();
    toRedis.lose('srem', 'silent');
    const res = await auth('logout', cookie);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('OUTCOME_UNKNOWN');
    expect(res.headers['set-cookie']).toBeUndefined(); // kept, so that they can press again
    await redisAnswers(async () => expect(await sessions()).toHaveLength(1));

    const again = await auth('logout', cookie);
    expect(again.status).toBe(204);
    expect((await refresh(cookie)).body.error.code).toBe('SESSION_EXPIRED');
    expect((await refresh(other)).status).toBe(200); // only this session ended
  });

  it('never arrived: the session is still there, and pressing again ends it', async () => {
    const cookie = await logIn();
    toRedis.lose('srem', 'dropped');
    expect((await auth('logout', cookie)).body.error.code).toBe('OUTCOME_UNKNOWN');
    await redisAnswers(async () => expect(await sessions()).toHaveLength(1));
    expect((await auth('logout', cookie)).status).toBe(204);
    expect(await sessions()).toHaveLength(0);
  });
});

describe('the login limit', () => {
  const counters = async () => {
    const keys = await redis.keys('auth:rl:login:ip:*');
    return Promise.all(keys.map(async (k) => [await redis.get(k), (await redis.ttl(k)) > 0]));
  };

  it('counted, but the answer was lost: nobody gets in, and it counts once', async () => {
    toRedis.lose('incr', 'silent');
    const res = await postLogin({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVER_BUSY');
    expect(res.headers['set-cookie']).toBeUndefined();
    // With an expiry, so it can't lock anybody out for good.
    expect(await redisAnswers(counters)).toEqual([['1', true]]);
    await logIn();
  });

  it('a frozen Redis lets no guess through, and the guesses still count', async () => {
    const wrong = () => postLogin({ email: EMAIL, password: 'wrong password' });
    for (let i = 0; i < 8; i += 1) expect((await wrong()).status).toBe(401);
    await frozenRedis.freeze();
    expect((await wrong()).status).toBe(503);
    await frozenRedis.thaw();
    const next = await redisAnswers(async () => {
      const res = await wrong();
      expect(res.status).not.toBe(503);
      return res;
    });
    expect([401, 429]).toContain(next.status);
    await wrong();
    await wrong();
    expect((await wrong()).status).toBe(429);
  });

  it('logged in, but forgetting the attempts failed: they are still logged in', async () => {
    toRedis.lose('auth:rl:login:pair:', 'dropped'); // the first is the count itself...
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(503);
    await redisAnswers(() => redis.ping());
    toRedis.lose('$3\r\ndel\r\n$', 'dropped'); // ...and this one only the reset sends
    await logIn();
  });
});

describe('the cache of the Owner’s figures', () => {
  let world: Awaited<ReturnType<typeof moneyWorld>>;
  let invoice: string;
  const FIVE_MINUTES = 5 * 60 * 1000;

  beforeAll(async () => {
    world = await moneyWorld();
    invoice = await world.rent('2026-12');
  });

  const redisNow = async () => Number((await redis.time())[0]) * 1000;
  const answers = async () => {
    const keys = await redis.keys('analytics:*:*');
    return keys.filter((key) => !key.endsWith(':version'));
  };
  const received = async () => JSON.stringify(await summaryOf());

  it.each(['dropped', 'silent'] as const)(
    'clearing it failed (%s): the payment is a success, and old figures go within 5 minutes',
    async (how) => {
      const before = await received();
      toRedis.lose('analytics:version', how);
      const wroteAt = await redisNow();
      await world.pay(invoice, 100_000, '2026-12-01'); // expects 201
      await redisAnswers(() => redis.ping());

      const after = await redisAnswers(received);
      if (how === 'silent') {
        expect(after).not.toBe(before); // it had been cleared after all
        return;
      }
      expect(after).toBe(before); // the old figures: this is the case the limit is for
      for (const key of await answers()) {
        expect(await redis.pexpiretime(key)).toBeLessThanOrEqual(wroteAt + FIVE_MINUTES + 1_000);
      }
      await redis.del(...(await answers())); // what Redis does when that moment comes
      expect(await received()).not.toBe(before);
    },
  );

  it('a slow reading that began before the write is gone 5 minutes after the write too', async () => {
    const began = await redisNow();
    toPostgres.before('"public"."Payment"', () => sleep(700));
    await received();
    const [key] = await answers();
    // Not 5 minutes after it was stored: that would be longer after the write.
    expect(await redis.pexpiretime(key!)).toBeLessThanOrEqual(began + 1_000 + FIVE_MINUTES);
  });

  it('a frozen Redis: writes and figures both work, without the cache', async () => {
    await frozenRedis.freeze();
    await world.pay(invoice, 100_000, '2026-12-02');
    expect((await summaryOf()).month).toBeDefined();
    expect(await prisma.payment.count({ where: { invoiceId: invoice } })).toBeGreaterThan(0);
  });
});
