import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAnalyticsCache } from '../../lib/analyticsCache.js';
import { freshOwner, moneyWorld, ownerPosts, summaryOf } from '../../test/analyticsHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { countStatements, tokenOf } from '../../test/portalHelpers.js';
import { api, newBuilding, newFlat, newFloor, ownerToken } from '../../test/propertyHelpers.js';
import { prisma } from '../../lib/prisma.js';

// GET /analytics/… (group H). NOW is 12:00 on 17 Dec 2026 in India. What counts as income and
// cash is in money.test.ts, days let in occupancy.test.ts, the cache in analytics.cache.test.ts.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function get(path: string, status = 200) {
  const res = await api(await freshOwner()).get(`/analytics${path}`);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}

function expense(category: string, amountPaise: number, incurredOn: string, extra: object = {}) {
  return ownerPosts('/expenses', {
    requestId: crypto.randomUUID(),
    category,
    amountPaise,
    incurredOn,
    description: `${category} work`,
    paymentMethod: 'CASH',
    ...extra,
  });
}

// The flats came into the app at the start of November.
async function enteredInNovember() {
  await prisma.flat.updateMany({ data: { createdAt: new Date('2026-11-01T00:00:00+05:30') } });
  await clearAnalyticsCache(); // written directly, so nothing else cleared it
}

describe('GET /analytics/summary', () => {
  it('puts the month together', async () => {
    const { rent, pay, charge, creditNote } = await moneyWorld();
    await enteredInNovember();
    const november = await rent('2026-11', { dueDate: '2026-11-05' });
    const december = await rent('2026-12', { dueDate: '2026-12-20' });
    await rent('2026-10', { status: 'VOID', issueDate: '2026-12-02', dueDate: '2026-12-05' });
    await pay(december, 1_200_000, '2026-12-10');
    await charge(80_000);
    await creditNote(november, 100_000);
    await expense('REPAIRS', 250_000, '2026-12-03');
    await expense('CLEANING', 50_000, '2026-11-30');

    expect(await get('/summary')).toEqual({
      month: '2026-12',
      billedPaise: 1_580_000,
      creditNotesPaise: 100_000,
      cash: {
        receivedPaise: 1_200_000,
        rentAndChargesPaise: 1_200_000,
        depositsPaise: 0,
        creditPaise: 0,
        refundedPaise: 0,
      },
      income: {
        totalPaise: 1_200_000,
        rentPaise: 1_200_000,
        chargesPaise: 0,
        creditNotesPaise: 0,
      },
      expensesPaise: 250_000,
      netPaise: 950_000,
      heldChange: { creditPaise: 0, depositsPaise: 0 },
      // Flat 101 let and 102 empty, 17 days each.
      occupancy: { daysLet: 17, daysAvailable: 34, percent: 50 },
      outstanding: {
        rentAndChargesPaise: 1_400_000 + 300_000 + 80_000,
        depositsPaise: 0,
        overduePaise: 1_400_000,
      },
    });
    const past = await get('/summary?month=2026-11');
    expect(past).toMatchObject({
      billedPaise: 1_500_000,
      expensesPaise: 50_000,
      netPaise: -50_000,
      occupancy: { daysLet: 30, daysAvailable: 60, percent: 50 },
      outstanding: { rentAndChargesPaise: 1_780_000 }, // as of now, whichever month is asked for
    });
  });

  it('an empty app: zeros, and no percentage of nothing', async () => {
    await ownerToken();
    const october = await get('/summary?month=2026-10');
    expect(october.occupancy).toEqual({ daysLet: 0, daysAvailable: 0, percent: null });
    expect(october.cash.refundedPaise).toBe(0);
  });

  it('refuses a month to come, at the field', async () => {
    await moneyWorld();
    const { error } = await get('/summary?month=2027-01', 400);
    expect(error.details).toEqual([{ path: ['month'], message: "That month hasn't started yet." }]);
    await get('/summary?month=2026-13', 400);
    await get('/summary?year=2026', 400);
  });
});

describe('GET /analytics/collections-trend', () => {
  it('gives every month, the empty ones too, and agrees with the summaries', async () => {
    const { rent, pay } = await moneyWorld();
    await pay(await rent('2026-10'), 1_700_000, '2026-10-05');
    await expense('REPAIRS', 250_000, '2026-12-03');
    const { months } = await get('/collections-trend?months=3');
    expect(months).toEqual([
      {
        month: '2026-10',
        billedPaise: 1_500_000,
        receivedPaise: 1_700_000,
        refundedPaise: 0,
        incomePaise: 1_500_000,
        expensesPaise: 0,
      },
      expect.objectContaining({ month: '2026-11', receivedPaise: 0, incomePaise: 0 }),
      expect.objectContaining({ month: '2026-12', expensesPaise: 250_000 }),
    ]);
    for (const month of months) {
      const summary = await summaryOf(month.month);
      expect(month.incomePaise).toBe(summary.income.totalPaise);
      expect(month.receivedPaise).toBe(summary.cash.receivedPaise);
      expect(month.billedPaise).toBe(summary.billedPaise);
    }
  });

  it('12 months by default, 36 at most, across a new year', async () => {
    await moneyWorld();
    const { months } = await get('/collections-trend');
    expect(months).toHaveLength(12);
    expect(months[0].month).toBe('2026-01');
    const long = (await get('/collections-trend?months=36')).months;
    expect([long[0].month, long[35].month]).toEqual(['2024-01', '2026-12']);
    for (const bad of ['0', '37', 'x', '1.5']) {
      await get(`/collections-trend?months=${bad}`, 400);
    }
  });
});

describe('GET /analytics/occupancy', () => {
  it('by building, this month so far or the days asked for', async () => {
    await moneyWorld();
    const owner = await freshOwner();
    const second = await newBuilding(owner, { name: 'Lake View' });
    const flat = await newFlat(owner, await newFloor(owner, second, { number: 1 }), {
      number: '1',
    });
    await addLeaseWithRoster(flat, 'ENDED', [], {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      moveOutDate: '2026-12-10',
    });
    await enteredInNovember();
    const now = await get('/occupancy');
    expect(now).toEqual({
      from: '2026-12-01',
      to: '2026-12-17',
      total: { daysLet: 27, daysAvailable: 51, percent: 52.9 },
      buildings: [
        {
          building: { id: expect.any(String), name: 'Sunrise Apartments' },
          flats: 2,
          daysLet: 17,
          daysAvailable: 34,
          percent: 50,
        },
        {
          building: { id: second, name: 'Lake View' },
          flats: 1,
          daysLet: 10,
          daysAvailable: 17,
          percent: 58.8,
        },
      ],
    });
    const november = await get('/occupancy?from=2026-11-01&to=2026-11-30');
    expect(november.total).toEqual({ daysLet: 30, daysAvailable: 90, percent: 33.3 });
  });

  it('a draft and a cancelled lease let nothing', async () => {
    const { emptyFlatId } = await moneyWorld();
    await addLeaseWithRoster(emptyFlatId, 'DRAFT', [], {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
    });
    await addLeaseWithRoster(emptyFlatId, 'CANCELLED', [], {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
    });
    await enteredInNovember();
    expect((await get('/occupancy')).total.daysLet).toBe(17);
  });
});

describe('GET /analytics/expenses-breakdown', () => {
  it('by category, the largest first, both days included, voided ones left out', async () => {
    await moneyWorld();
    await expense('REPAIRS', 100_000, '2026-12-01');
    await expense('REPAIRS', 50_000, '2026-12-17');
    await expense('CLEANING', 200_000, '2026-12-05');
    await expense('SECURITY', 999_999, '2026-11-30');
    const wrong = await expense('LEGAL', 700_000, '2026-12-05');
    await ownerPosts(`/expenses/${wrong.expense.id}/void`, { reason: 'Twice' }, 200);
    expect(await get('/expenses-breakdown')).toEqual({
      from: '2026-12-01',
      to: '2026-12-17',
      totalPaise: 350_000,
      categories: [
        { category: 'CLEANING', amountPaise: 200_000, count: 1 },
        { category: 'REPAIRS', amountPaise: 150_000, count: 2 },
      ],
    });
  });

  it('refuses a range the form should fix, at the field', async () => {
    await moneyWorld();
    const cases = [
      ['?from=2026-12-01', 'to'],
      ['?to=2026-12-01', 'from'],
      ['?from=2026-12-02&to=2026-12-01', 'to'],
      ['?from=2025-01-01&to=2026-01-02', 'to'], // 367 days
    ];
    for (const [query, field] of cases) {
      const { error } = await get(`/expenses-breakdown${query}`, 400);
      expect(error.details[0].path).toEqual([field]);
    }
    await get('/expenses-breakdown?from=2024-01-01&to=2024-12-31'); // 366, a leap year
  });
});

describe('all of them', () => {
  const PATHS = ['/summary', '/collections-trend', '/occupancy', '/expenses-breakdown'];

  it('a tenant is refused and told no figure; so is nobody', async () => {
    const { priya } = await moneyWorld();
    for (const path of PATHS) {
      const refused = await api(await tokenOf(priya)).get(`/analytics${path}`);
      expect(refused.status).toBe(403);
      expect(Object.keys(refused.body)).toEqual(['error']);
      expect((await api('nonsense').get(`/analytics${path}`)).status).toBe(401);
    }
  });

  it('take as many queries for two years of payments as for one month', async () => {
    const { rent, pay } = await moneyWorld();
    const owner = await freshOwner();
    const count = async () => {
      await clearAnalyticsCache();
      return countStatements(() => api(owner).get('/analytics/collections-trend?months=24'));
    };
    await pay(await rent('2026-01'), 1_500_000, '2026-01-05');
    const one = await count();
    for (const month of ['02', '03', '04', '05', '06']) {
      await pay(await rent(`2026-${month}`), 1_600_000, `2026-${month}-05`);
    }
    expect(await count()).toBe(one);
  });
});
