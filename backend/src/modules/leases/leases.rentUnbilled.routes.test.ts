import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { countStatements } from '../../test/portalHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';

// Piece 50: GET /leases?rentUnbilled=, live leases whose rent the monthly job should have billed
// and didn't. Last month's, and this month's once the generation day has come.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOON_10_DEC = '2026-12-10T06:30:00Z'; // 12:00 in India

// The Owner, n flats and Priya, at `at`. Generation day 5 unless the test says otherwise.
async function setup(
  at: string,
  { flats: count = 1, generationDay = 5, timezone = 'Asia/Kolkata' } = {},
) {
  vi.setSystemTime(new Date(at));
  let owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, count);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  await prisma.appSettings.create({
    data: {
      businessName: 'Test Properties',
      businessAddress: 'Somewhere',
      invoiceGenerationDay: generationDay,
      invoiceDueDay: Math.max(5, generationDay), // never before the generation day (CHECK)
      timezone,
    },
  });
  let number = 900;
  const listed = async (flag = 'true', limit = 100) => {
    const res = await api(owner).get(`/leases?rentUnbilled=${flag}&limit=${limit}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.items as { id: string; unbilledMonths?: string[] }[];
  };
  return {
    get owner() {
      return owner;
    },
    lease: (i: number, status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) =>
      addLeaseWithRoster(flats[i]!, status, [{ tenantId: priya, role: 'PRIMARY' }], {
        endDate: '2027-11-30',
        ...fixture,
      }),
    // A RENT invoice for the days from `periodStart`.
    billed: (leaseId: string, periodStart: string, status: 'ISSUED' | 'VOID' | 'PAID' = 'ISSUED') =>
      addInvoice(leaseId, (number += 1), {
        type: 'RENT',
        status,
        periodStart,
        periodEnd: periodStart,
      }),
    listed,
    // The one lease's months; undefined when it isn't listed.
    monthsOf: async (leaseId: string) =>
      (await listed()).find((item) => item.id === leaseId)?.unbilledMonths,
    moveClockTo: async (next: string) => {
      vi.setSystemTime(new Date(next));
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.com' } });
      owner = await signAccessToken({ userId: user.id, role: 'OWNER' });
    },
  };
}

describe('GET /leases?rentUnbilled=: which months', () => {
  it.each([
    // [when, in India, generation day, months missing for a lease never billed]
    ['2026-12-04T18:15:00Z', '4 Dec 23:45', 5, ['2026-11']],
    ['2026-12-04T18:45:00Z', '5 Dec 00:15, still the 4th in UTC', 5, ['2026-11', '2026-12']],
    ['2026-12-31T18:15:00Z', '31 Dec 23:45', 1, ['2026-11', '2026-12']],
    ['2026-12-31T18:45:00Z', '1 Jan 00:15, still 2026 in UTC', 1, ['2026-12', '2027-01']],
    ['2026-12-31T18:45:00Z', '1 Jan 00:15, before the generation day', 5, ['2026-12']],
    ['2027-02-28T18:45:00Z', '1 Mar 00:15, still February in UTC', 28, ['2027-02']],
  ])('%s (%s), generation day %i', async (at, _india, generationDay, months) => {
    const world = await setup(at, { generationDay });
    const id = await world.lease(0);
    expect(await world.monthsOf(id)).toEqual(months);
  });

  it("in the Owner's time zone, not India's: still 31 Dec in Los Angeles", async () => {
    const world = await setup('2027-01-01T07:30:00Z', {
      generationDay: 1,
      timezone: 'America/Los_Angeles',
    });
    const id = await world.lease(0);
    expect(await world.monthsOf(id)).toEqual(['2026-11', '2026-12']);
    await world.moveClockTo('2027-01-01T08:15:00Z'); // 1 Jan 00:15 there
    expect(await world.monthsOf(id)).toEqual(['2026-12', '2027-01']);
  });

  it('only the months that are missing, and a VOID month counts as billed', async () => {
    const world = await setup(NOON_10_DEC, { flats: 4 });
    const both = await world.lease(0);
    const onlyDecember = await world.lease(1);
    await world.billed(onlyDecember, '2026-11-01', 'PAID');
    const onlyNovember = await world.lease(2);
    await world.billed(onlyNovember, '2026-12-01');
    const waived = await world.lease(3);
    await world.billed(waived, '2026-11-01', 'VOID');
    await world.billed(waived, '2026-12-01', 'VOID');

    const items = await world.listed();
    expect(items.map((item) => [item.id, item.unbilledMonths])).toEqual([
      [both, ['2026-11', '2026-12']],
      [onlyDecember, ['2026-12']],
      [onlyNovember, ['2026-11']],
    ]);
    // false is everything else, and says nothing about months.
    const rest = await world.listed('false');
    expect(rest.map((item) => item.id)).toEqual([waived]);
    expect(rest[0]).not.toHaveProperty('unbilledMonths');
  });

  it('a charge in the month is not its rent, nor is a bill for the month before', async () => {
    const world = await setup(NOON_10_DEC);
    const id = await world.lease(0, 'ACTIVE', { startDate: '2026-12-01' });
    await addInvoice(id, 801, { type: 'CHARGE', periodStart: '2026-12-01' });
    await world.billed(id, '2026-11-30');
    expect(await world.monthsOf(id)).toEqual(['2026-12']);
    await world.billed(id, '2026-12-31'); // a lease starting on the last day is billed from it
    expect(await world.monthsOf(id)).toBeUndefined();
  });
});

describe('GET /leases?rentUnbilled=: which leases', () => {
  it.each<[string, LeaseStatus, LeaseFixture, string[] | undefined]>([
    [
      'started on the last day of last month',
      'ACTIVE',
      { startDate: '2026-11-30' },
      ['2026-11', '2026-12'],
    ],
    ['started on the 1st', 'ACTIVE', { startDate: '2026-12-01' }, ['2026-12']],
    ['starts on the last day of this month', 'ACTIVE', { startDate: '2026-12-31' }, ['2026-12']],
    ['starts next month', 'ACTIVE', { startDate: '2027-01-01' }, undefined],
    ['leaving on the 1st', 'NOTICE', { moveOutDate: '2026-12-01' }, ['2026-11', '2026-12']],
    ['left on the last day of last month', 'NOTICE', { moveOutDate: '2026-11-30' }, ['2026-11']],
    ['left before last month', 'NOTICE', { moveOutDate: '2026-10-31' }, undefined],
    ['a draft', 'DRAFT', {}, undefined],
    ['ended', 'ENDED', { moveOutDate: '2026-12-05' }, undefined],
    ['cancelled', 'CANCELLED', {}, undefined],
  ])('%s', async (_name, status, fixture, months) => {
    const world = await setup(NOON_10_DEC);
    const id = await world.lease(0, status, fixture);
    expect(await world.monthsOf(id)).toEqual(months);
  });
});

describe('GET /leases?rentUnbilled= and what bills the rent', () => {
  it('lists exactly what the job then bills, and afterwards only the gaps it leaves', async () => {
    const world = await setup(NOON_10_DEC, { flats: 5 });
    const old = await world.lease(0); // both months
    const recent = await world.lease(1, 'ACTIVE', { startDate: '2026-12-04' }); // December only
    const billed = await world.lease(2);
    await world.billed(billed, '2026-11-01');
    await world.billed(billed, '2026-12-01');
    const left = await world.lease(3, 'NOTICE', { moveOutDate: '2026-11-30' }); // November only
    await world.lease(4, 'DRAFT');

    const before = await world.listed();
    const missing = (month: string) =>
      before.filter((item) => item.unbilledMonths?.includes(month)).map((item) => item.id);
    expect(missing('2026-12')).toEqual([old, recent]);
    expect(missing('2026-11')).toEqual([old, left]);

    const run = await runMonthlyBilling(new Date(NOON_10_DEC));
    expect(run).toMatchObject({ ran: true, created: 2, failed: 0, previousMonthUnbilled: 2 });
    expect((await world.listed()).map((item) => [item.id, item.unbilledMonths])).toEqual([
      [old, ['2026-11']],
      [left, ['2026-11']],
    ]);
  });

  it('"Generate rent" can bill this month, so the Owner can clear the list by hand', async () => {
    const world = await setup(NOON_10_DEC);
    const id = await world.lease(0);
    const generate = (month: string) =>
      api(world.owner).post('/invoices/generate', { leaseId: id, month });
    expect((await generate('2026-12')).status).toBe(201);
    expect(await world.monthsOf(id)).toEqual(['2026-11']);
    expect((await generate('2026-11')).status).toBe(201);
    expect(await world.monthsOf(id)).toBeUndefined();
  });

  it('also before the generation day, when this month is not listed yet', async () => {
    const world = await setup('2026-12-01T06:30:00Z');
    const id = await world.lease(0, 'ACTIVE', { startDate: '2026-12-01' });
    expect(await world.monthsOf(id)).toBeUndefined();
    const res = await api(world.owner).post('/invoices/generate', {
      leaseId: id,
      month: '2026-12',
    });
    expect(res.status).toBe(201);
    await world.moveClockTo(NOON_10_DEC);
    expect(await world.monthsOf(id)).toBeUndefined();
  });
});

describe('GET /leases?rentUnbilled=: the list', () => {
  it('pages like any other, with the months on every row and no query per row', async () => {
    const world = await setup(NOON_10_DEC, { flats: 3 });
    const ids = [await world.lease(0), await world.lease(1), await world.lease(2)];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next: string = cursor === null ? '' : `&cursor=${cursor}`;
      const { body } = await api(world.owner).get(`/leases?rentUnbilled=true&limit=1${next}`);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].unbilledMonths).toEqual(['2026-11', '2026-12']);
      seen.push(body.items[0].id);
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(ids);

    const statements = (limit: number) =>
      countStatements(() => api(world.owner).get(`/leases?rentUnbilled=true&limit=${limit}`));
    expect(await statements(3)).toBe(await statements(1));
  });

  it('refuses a value that is not true or false', async () => {
    const world = await setup(NOON_10_DEC);
    const res = await api(world.owner).get('/leases?rentUnbilled=maybe');
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toEqual(['rentUnbilled']);
  });
});
