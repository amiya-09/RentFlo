import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyticsVersion, CACHE_SECONDS, clearAnalyticsCache } from '../../lib/analyticsCache.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { freshOwner, moneyWorld, ownerPosts, summaryOf } from '../../test/analyticsHelpers.js';
import { api, newBuilding, wait } from '../../test/propertyHelpers.js';
import { track } from '../../test/raceHelpers.js';
import { readIncome } from './money.js';

// The analytics cache (group H, ARCHITECTURE §4.7): never older than the last committed write.
// NOW is 12:00 on 17 Dec 2026 in India.

// The real one wrapped in vi.fn, so a test can count reads and hold one in the middle.
vi.mock('./money.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./money.js')>();
  return { ...actual, readIncome: vi.fn(actual.readIncome) };
});
const incomeSpy = vi.mocked(readIncome);
const { readIncome: realReadIncome } =
  await vi.importActual<typeof import('./money.js')>('./money.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  incomeSpy.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const income = async () => (await summaryOf()).income.totalPaise;

// A promise the test resolves itself.
function signal() {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => (done = resolve));
  return { promise, done };
}

describe('the analytics cache', () => {
  it('answers a second time without asking Postgres, and expires by itself', async () => {
    await moneyWorld();
    const first = await summaryOf();
    expect(await summaryOf()).toEqual(first);
    expect(incomeSpy).toHaveBeenCalledTimes(1);
    const [key] = await redis.keys('analytics:*summary*');
    const seconds = await redis.ttl(key!);
    expect(seconds).toBeGreaterThan(CACHE_SECONDS - 10);
    expect(seconds).toBeLessThanOrEqual(CACHE_SECONDS);
  });

  it('keeps questions apart: another month, another endpoint', async () => {
    const { rent, pay } = await moneyWorld();
    await pay(await rent('2026-11'), 1_500_000, '2026-11-20');
    expect((await summaryOf('2026-11')).income.totalPaise).toBe(1_500_000);
    expect((await summaryOf('2026-12')).income.totalPaise).toBe(0);
    expect((await summaryOf('2026-11')).income.totalPaise).toBe(1_500_000);
    const trend = await api(await freshOwner()).get('/analytics/collections-trend?months=2');
    expect(trend.body.months.map((m: { incomePaise: number }) => m.incomePaise)).toEqual([
      1_500_000, 0,
    ]);
  });

  it('a new day is a new question, though nothing was written', async () => {
    const { rent } = await moneyWorld();
    await rent('2026-12', { dueDate: '2026-12-17' });
    await clearAnalyticsCache(); // `rent` writes to the database directly
    expect((await summaryOf()).outstanding.overduePaise).toBe(0);
    vi.setSystemTime(new Date('2026-12-18T00:01:00+05:30'));
    expect((await summaryOf()).outstanding.overduePaise).toBe(1_500_000);
  });

  it('every kind of write shows at once: payment, charge, expense, settings, a building', async () => {
    const { rent, pay } = await moneyWorld();
    const december = await rent('2026-12');
    expect(await income()).toBe(0);
    await pay(december, 1_500_000, '2026-12-17');
    expect(await income()).toBe(1_500_000);

    await ownerPosts('/expenses', {
      requestId: crypto.randomUUID(),
      category: 'REPAIRS',
      amountPaise: 200_000,
      incurredOn: '2026-12-10',
      description: 'Pump',
      paymentMethod: 'CASH',
    });
    expect((await summaryOf()).expensesPaise).toBe(200_000);

    const settings = { businessName: 'B', businessAddress: 'A', timezone: 'Pacific/Auckland' };
    await prisma.$transaction((tx) => tx.appSettings.create({ data: { id: 1, ...settings } }));
    vi.setSystemTime(new Date('2026-12-31T18:00:00+05:30')); // January there already
    expect((await summaryOf()).month).toBe('2027-01');

    // The one write that isn't in a transaction.
    const before = await analyticsVersion();
    await newBuilding(await freshOwner(), { name: 'Second House' });
    expect(await analyticsVersion()).not.toBe(before);
  });
});

describe('cleared after the commit, never before', () => {
  it('the version changes only once other connections can see the row', async () => {
    const { rent } = await moneyWorld();
    const before = await analyticsVersion();
    await prisma.$transaction(async (tx) => {
      await tx.expense.create({
        data: {
          category: 'REPAIRS',
          amountPaise: 1,
          incurredOn: new Date('2026-12-10'),
          description: 'Pump',
          paymentMethod: 'CASH',
        },
      });
      expect(await prisma.expense.count()).toBe(0); // not committed yet
      expect(await analyticsVersion()).toBe(before);
    });
    expect(await prisma.expense.count()).toBe(1);
    expect(await analyticsVersion()).not.toBe(before);
    expect(await rent('2026-12')).toEqual(expect.any(String));
  });

  it('a transaction that fails, and one that only reads, clear nothing', async () => {
    const before = await analyticsVersion();
    await expect(
      prisma.$transaction(async () => {
        throw new Error('no');
      }),
    ).rejects.toThrow('no');
    await prisma.$transaction((tx) => tx.lease.count(), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
    expect(await analyticsVersion()).toBe(before);
    // The list form of $transaction goes the same way.
    await prisma.$transaction([prisma.user.updateMany({ where: {}, data: { phone: null } })]);
    expect(await analyticsVersion()).not.toBe(before);
  });
});

describe('races', () => {
  // The read has its old figures in hand; the payment commits and clears; only then does the read
  // store what it found. With "delete the key" instead of a version, that store would stay.
  it('R-cache: a slow read can`t put old figures back after a write', async () => {
    const { rent, pay } = await moneyWorld();
    const december = await rent('2026-12');
    const [hasRead, goOn] = [signal(), signal()];
    incomeSpy.mockImplementationOnce(async (...args) => {
      const entries = await realReadIncome(...args);
      hasRead.done();
      await goOn.promise;
      return entries;
    });

    const slow = track(summaryOf());
    await hasRead.promise;
    await pay(december, 1_500_000, '2026-12-17');
    expect(slow.isDone()).toBe(false);
    goOn.done();
    expect((await slow.promise).income.totalPaise).toBe(0); // it began before the payment
    expect(await income()).toBe(1_500_000);
    expect(await income()).toBe(1_500_000);
  });

  // The other way round: a read during the write, before its commit. It must not find a version
  // that outlives the commit.
  it('R-cache2: figures read while a payment is being written don`t outlive its commit', async () => {
    const { rent } = await moneyWorld();
    const december = await rent('2026-12');
    const [written, commit] = [signal(), signal()];
    const write = track(
      prisma.$transaction(
        async (tx) => {
          await tx.payment.create({
            data: {
              invoiceId: december,
              method: 'CASH',
              status: 'SUCCEEDED',
              amountPaise: 1_500_000,
              appliedPaise: 1_500_000,
              paidOn: new Date('2026-12-17'),
            },
          });
          await tx.invoice.update({
            where: { id: december },
            data: { paidPaise: 1_500_000, status: 'PAID' },
          });
          written.done();
          await commit.promise;
        },
        { timeout: 20_000 },
      ),
    );
    await written.promise;
    await wait(20);
    expect(await income()).toBe(0);
    commit.done();
    await write.promise;
    expect(await income()).toBe(1_500_000);
  });
});

describe('when Redis is down', () => {
  it('reads come from Postgres, and a write still succeeds', async () => {
    const { rent, pay } = await moneyWorld();
    const december = await rent('2026-12');
    const down = () => Promise.reject(new Error('connection refused'));
    vi.spyOn(redis, 'get').mockImplementation(down as never);
    vi.spyOn(redis, 'set').mockImplementation(down as never);
    expect(await income()).toBe(0);
    await pay(december, 1_500_000, '2026-12-17'); // expects a 201
    expect(await income()).toBe(1_500_000);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain('clear the analytics');
  });

  it('losing everything it held is only a slower answer', async () => {
    const { rent, pay } = await moneyWorld();
    await pay(await rent('2026-12'), 1_500_000, '2026-12-17');
    const before = await analyticsVersion();
    await redis.flushdb();
    expect(await income()).toBe(1_500_000);
    expect(await analyticsVersion()).not.toBe(before); // never a number that comes back
  });
});
