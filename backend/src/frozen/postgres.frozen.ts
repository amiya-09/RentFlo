import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { moneyWorld } from '../test/analyticsHelpers.js';
import { expectLedgerConsistent } from '../test/invoiceHelpers.js';
import { api, VALID_BUILDING } from '../test/propertyHelpers.js';
import { services } from './setup.js';

// Shorter than the real limits, so the tests don't take minutes. realLimits.frozen.ts has those.
vi.mock('../lib/timeLimits.js', () => ({
  DB_CONNECT_MS: 600,
  DB_QUERY_MS: 800,
  REDIS_COMMAND_MS: 300,
  REDIS_SILENCE_MS: 900,
}));

const { postgres, toPostgres } = services;
const BUSY = { status: 503, code: 'SERVER_BUSY', retryAfter: '5' };
const UNKNOWN = { status: 500, code: 'OUTCOME_UNKNOWN', retryAfter: undefined };

type Answer = Awaited<ReturnType<ReturnType<typeof api>['get']>>;
const answered = (res: Answer) => ({
  status: res.status,
  code: res.body.error?.code,
  retryAfter: res.headers['retry-after'],
});

let world: Awaited<ReturnType<typeof moneyWorld>>;
let owner: ReturnType<typeof api>;
const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

beforeAll(async () => {
  world = await moneyWorld();
  const { signAccessToken } = await import('../lib/jwt.js');
  const { id } = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  owner = api(await signAccessToken({ userId: id, role: 'OWNER' }));
});

afterEach(async () => {
  await postgres.thaw();
  // Whatever a test lost or froze, the next request works: broken connections were thrown away.
  expect((await owner.get('/buildings')).status).toBe(200);
});

// Connections that don't answer are closed, so after this the next request must open a new one.
async function closeOpenConnections(): Promise<void> {
  await Promise.allSettled(Array.from({ length: 10 }, () => prisma.user.count()));
}

const buildings = () => prisma.building.count();

describe('nothing was sent that could be saved: SERVER_BUSY, try again', () => {
  it('a read, when Postgres freezes with the connection open', async () => {
    await postgres.freeze();
    const started = performance.now();
    const res = await owner.get('/buildings');
    expect(answered(res)).toEqual(BUSY);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(res.body.error.message).toBe(
      'The server is busy right now. Nothing was changed. Try again in a few seconds.',
    );
  });

  it('a write that never got a connection, and it was not saved', async () => {
    const before = await buildings();
    await postgres.freeze();
    await closeOpenConnections();
    expect(answered(await owner.post('/buildings', VALID_BUILDING))).toEqual(BUSY);
    await postgres.thaw();
    await sleep(300); // whatever Postgres still had to work through
    expect(await buildings()).toBe(before);
  });

  it('a transaction that could not start because every connection was in use', async () => {
    const invoice = await world.rent('2026-02');
    const held = Array.from({ length: 10 }, () =>
      prisma.$queryRaw`SELECT 1 FROM pg_sleep(0.7)`.catch(() => null),
    );
    await sleep(50);
    const res = await owner.post(`/invoices/${invoice}/void`, { reason: 'Raised twice' });
    await Promise.all(held);
    expect(answered(res)).toEqual(BUSY);
    const { status } = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice } });
    expect(status).toBe('ISSUED');
  });

  it('a transaction that only reads, frozen in the middle', async () => {
    toPostgres.before('"public"."Invoice"', postgres.freeze);
    expect(answered(await owner.get('/dashboard'))).toEqual(BUSY);
  });
});

describe('something was sent, so nobody knows: OUTCOME_UNKNOWN, and never "try again"', () => {
  it('a single write whose answer was lost: it had been saved', async () => {
    const before = await buildings();
    toPostgres.lose('INSERT INTO "public"."Building"', 'silent');
    const res = await owner.post('/buildings', VALID_BUILDING);
    expect(answered(res)).toEqual(UNKNOWN);
    expect(res.body.error.message).toBe(
      "We can't tell whether that was saved. Look first: it may have gone through.",
    );
    expect(await buildings()).toBe(before + 1);
  });

  it('a transaction frozen in the middle: it was undone, and the same request then works', async () => {
    const invoice = await world.rent('2026-03');
    const body = payment(500_000);
    toPostgres.before('INSERT INTO "public"."Payment"', postgres.freeze);
    expect(answered(await owner.post(`/invoices/${invoice}/payments`, body))).toEqual(UNKNOWN);
    await postgres.thaw();
    await sleep(300);
    expect(await prisma.payment.count({ where: { invoiceId: invoice } })).toBe(0);

    expect((await owner.post(`/invoices/${invoice}/payments`, body)).status).toBe(201);
    expect(await prisma.payment.count({ where: { invoiceId: invoice } })).toBe(1);
    await expectLedgerConsistent(world.leaseId);
  });

  const payment = (amountPaise: number) => ({
    method: 'CASH',
    amountPaise,
    paidOn: '2026-12-01',
    payerTenantId: world.priya,
    requestId: randomUUID(),
  });

  describe.each(['silent', 'cut'] as const)('a COMMIT whose answer was lost (%s)', (how) => {
    it('payment: saved once, however often the same request is sent', async () => {
      const invoice = await world.rent(how === 'silent' ? '2026-04' : '2026-05');
      const body = payment(400_000);
      const pay = () => owner.post(`/invoices/${invoice}/payments`, body);
      toPostgres.lose('COMMIT', how);
      expect(answered(await pay())).toEqual(UNKNOWN);

      const saved = await prisma.payment.findMany({ where: { invoiceId: invoice } });
      expect(saved).toHaveLength(1);
      for (let again = 0; again < 2; again += 1) {
        const res = await pay();
        expect(res.status).toBe(200);
        expect(res.body.payment.id).toBe(saved[0]!.id);
      }
      expect(await prisma.payment.count({ where: { invoiceId: invoice } })).toBe(1);
      const { paidPaise } = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice } });
      expect(paidPaise).toBe(400_000);
      await expectLedgerConsistent(world.leaseId);
    });

    it('charge: raised once, however often the same request is sent', async () => {
      const before = await prisma.invoice.count();
      const lines = [{ kind: 'OTHER', description: 'Broken window', amountPaise: 90_000 }];
      const body = { leaseId: world.leaseId, lines, requestId: randomUUID() };
      toPostgres.lose('COMMIT', how);
      expect(answered(await owner.post('/invoices', body))).toEqual(UNKNOWN);
      expect(await prisma.invoice.count()).toBe(before + 1);

      const res = await owner.post('/invoices', body);
      expect(res.status).toBe(200);
      const saved = await prisma.invoice.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
      expect(res.body.invoice.id).toBe(saved.id);
      expect(await prisma.invoice.count()).toBe(before + 1);
      await expectLedgerConsistent(world.leaseId);
    });
  });
});

it('logs what happened, without whose request it was', async () => {
  logged.mockClear();
  toPostgres.lose('INSERT INTO "public"."User"', 'silent');
  const body = { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210' };
  const res = await owner.post('/tenants', body);
  expect(answered(res)).toEqual(UNKNOWN);
  const lines = logged.mock.calls.flat().map(String).join('\n');
  expect(lines).toContain('No answer from Postgres or Redis, answered OUTCOME_UNKNOWN');
  expect(lines).not.toMatch(/asha|9876543210/i);
});
