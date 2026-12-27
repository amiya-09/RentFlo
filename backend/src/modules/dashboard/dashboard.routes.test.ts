import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { addCredit, addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { ownerDoes, raiseAsOwner } from '../../test/maintenanceHelpers.js';
import { tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { captureProblemRefund, finish } from '../../test/razorpayRefundHelpers.js';
import type { Dashboard, DashboardCounts } from './dashboard.service.js';

// Piece 50: GET /dashboard. Each count must equal the number of rows on the list it links to.
// NOW is 12:00 on 17 Dec 2026 in India.

// The real one wrapped in vi.fn, so the snapshot test can write between two of the reads.
vi.mock('../../lib/billingSettings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/billingSettings.js')>();
  return { ...actual, readBillingSettings: vi.fn(actual.readBillingSettings) };
});
const settingsSpy = vi.mocked(readBillingSettings);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ZERO: DashboardCounts = {
  leasesNeedingEnding: 0,
  leasesExpiring: 0,
  renewalsReady: 0,
  rentUnbilled: 0,
  leasesWithCreditToRefund: 0,
  overdueInvoices: 0,
  captureProblems: 0,
  depositsInSettlement: 0,
  unfinishedRefunds: 0,
  openMaintenance: 0,
  webhookProblems: 0,
};

// The list each count belongs to: the filter its card opens.
const LISTS: Record<keyof DashboardCounts, string> = {
  leasesNeedingEnding: '/leases?needsEnding=true',
  leasesExpiring: '/leases?expiringWithinDays=30',
  renewalsReady: '/leases?renewalReady=true',
  rentUnbilled: '/leases?rentUnbilled=true',
  leasesWithCreditToRefund: '/leases?creditToRefund=true',
  overdueInvoices: '/invoices?overdue=true',
  captureProblems: '/payments?captureProblem=true',
  depositsInSettlement: '/deposits?status=IN_SETTLEMENT',
  unfinishedRefunds: '/razorpay-refunds?unfinished=true',
  openMaintenance: '/maintenance?open=true',
  webhookProblems: '/webhook-events?open=true',
};

async function dashboard(token: string, query = ''): Promise<Dashboard> {
  const res = await api(token).get(`/dashboard${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

// Every row of a list, read one at a time so a mistake in the paging would show too.
async function rowsOf(token: string, path: string): Promise<{ id: string }[]> {
  const rows: { id: string }[] = [];
  let cursor: string | null = null;
  do {
    const next: string = cursor === null ? '' : `&cursor=${cursor}`;
    const res = await api(token).get(`${path}&limit=1${next}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    rows.push(...res.body.items);
    cursor = res.body.nextCursor;
  } while (cursor !== null);
  expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  return rows;
}

async function listTotals(token: string): Promise<DashboardCounts> {
  const totals = { ...ZERO };
  for (const key of Object.keys(LISTS) as (keyof DashboardCounts)[]) {
    totals[key] = (await rowsOf(token, LISTS[key])).length;
  }
  return totals;
}

// The Owner, Priya and as many flats as there will be live leases.
async function setup(flatCount: number) {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, flatCount);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  let number = 0;
  return {
    owner,
    priya,
    flats,
    lease: (flat: number, status: LeaseStatus, fixture: LeaseFixture = {}) =>
      addLeaseWithRoster(flats[flat]!, status, [{ tenantId: priya, role: 'PRIMARY' }], {
        endDate: '2027-11-30',
        ...fixture,
      }),
    invoice: (leaseId: string, fixture: Parameters<typeof addInvoice>[2] = {}) =>
      addInvoice(leaseId, (number += 1), fixture),
  };
}

// Something in every list, in numbers that differ where they can, and next to each a row that
// only just doesn't belong.
async function busyOwner() {
  const world = await setup(10);
  const { lease, invoice } = world;

  // Past their last day: 3. The one leaving today is still in, so it's expiring instead.
  await lease(0, 'NOTICE', { moveOutDate: '2026-12-16' });
  await lease(1, 'NOTICE', { moveOutDate: '2026-12-10' });
  await lease(2, 'NOTICE', { moveOutDate: '2026-12-01' });
  // Last day within 30 days: 4, the first and last day included.
  await lease(3, 'NOTICE', { moveOutDate: '2026-12-17' });
  await lease(4, 'ACTIVE', { endDate: '2026-12-17' });
  const renewing = await lease(5, 'ACTIVE', { endDate: '2026-12-31' });
  await lease(6, 'ACTIVE', { endDate: '2027-01-16' });
  const later = await lease(7, 'ACTIVE', { endDate: '2027-01-31' });
  // Renewals: one can be activated, one not until January.
  await lease(5, 'DRAFT', { startDate: '2027-01-01', previousLeaseId: renewing });
  await lease(7, 'DRAFT', { startDate: '2027-02-01', previousLeaseId: later });

  // Rent: `renewing` is billed for both months (PAID, so not overdue), `later` for November only,
  // and `home` for December only. So 8 leases: six missing both months and one missing each.
  const months = async (id: string, starts: string[]) => {
    for (const periodStart of starts) {
      await invoice(id, { type: 'RENT', status: 'PAID', periodStart, periodEnd: periodStart });
    }
  };
  await months(renewing, ['2026-11-01', '2026-12-01']);
  await months(later, ['2026-11-01']);
  const home = await lease(8, 'ACTIVE');
  await months(home, ['2026-12-01']);

  // Overdue: 5, and one due today that isn't yet.
  for (let n = 0; n < 5; n += 1) {
    await invoice(home, { dueDate: '2026-12-16' });
  }
  await invoice(home, { dueDate: '2026-12-17' });

  // Ended, with credit to refund: 2, and one with none.
  await addCredit(await lease(9, 'ENDED', { moveOutDate: '2026-10-31' }), 100_000);
  await addCredit(await lease(9, 'ENDED', { moveOutDate: '2026-09-30' }), 200_000);
  await lease(9, 'ENDED', { moveOutDate: '2026-08-31' });

  // Deposits being settled: 1, and one still held.
  const settling = await lease(9, 'ENDED', { moveOutDate: '2026-07-31', depositPaise: 500_000 });
  await invoice(settling, { type: 'DEPOSIT', status: 'PAID', totalPaise: 500_000 });
  await prisma.deposit.update({ where: { leaseId: settling }, data: { status: 'IN_SETTLEMENT' } });
  const held = await lease(9, 'ACTIVE', { depositPaise: 500_000, startDate: '2027-01-01' });
  await invoice(held, { type: 'DEPOSIT', status: 'PAID', totalPaise: 500_000 });

  // Capture problems, each with its refund: 4 open problems, 1 of the refunds already sent.
  for (let n = 0; n < 4; n += 1) {
    const other = await invoice(home, { dueDate: '2026-12-31', totalPaise: 500_000 });
    const { refundId } = await captureProblemRefund(other, 500_000);
    if (n === 0) {
      await finish(refundId, { status: 'processed', razorpayRefundId: 'rfnd_madeUp1' });
    }
  }

  // Maintenance: 2 open, one of them started, and one finished.
  const request = await raiseAsOwner(world.owner, { flatId: world.flats[8]! });
  await raiseAsOwner(world.owner, { flatId: world.flats[8]! });
  await ownerDoes(world.owner, request.id, 'start', {});
  const finished = await raiseAsOwner(world.owner, { flatId: world.flats[8]! });
  await ownerDoes(world.owner, finished.id, 'start', {});
  await ownerDoes(world.owner, finished.id, 'resolve', { note: 'New washer' });

  // Webhook messages: 1 with a problem, one dealt with, one that was fine.
  await prisma.webhookEvent.createMany({
    data: [
      { error: 'No payment of ours has order order_1.' },
      {
        error: 'No payment of ours has order order_2.',
        resolvedAt: new Date(),
        resolvedByUserId: randomUUID(),
        resolutionNote: 'A test payment',
      },
      { processedAt: new Date() },
    ].map((row, i) => ({
      ...row,
      provider: 'RAZORPAY' as const,
      eventId: `evt_${i}`,
      eventType: 'payment.captured',
      payload: {},
    })),
  });
  return world;
}

describe('GET /dashboard', () => {
  it('counts exactly the rows of the list each count links to', async () => {
    const { owner } = await busyOwner();
    const { counts, unbilledMonths } = await dashboard(owner);
    expect(counts).toEqual(await listTotals(owner));
    expect(counts).toEqual({
      leasesNeedingEnding: 3,
      leasesExpiring: 4,
      renewalsReady: 1,
      rentUnbilled: 8,
      leasesWithCreditToRefund: 2,
      overdueInvoices: 5,
      captureProblems: 3, // the one whose refund was sent is resolved
      depositsInSettlement: 1,
      unfinishedRefunds: 3,
      openMaintenance: 2,
      webhookProblems: 1,
    });
    // The months add up to the list's own rows, month by month.
    const rows = (await rowsOf(owner, LISTS.rentUnbilled)) as unknown as {
      unbilledMonths: string[];
    }[];
    for (const { month, leases } of unbilledMonths) {
      expect(rows.filter((row) => row.unbilledMonths.includes(month))).toHaveLength(leases);
    }
    expect(unbilledMonths).toEqual([
      { month: '2026-11', leases: 7 },
      { month: '2026-12', leases: 7 },
    ]);
  });

  it('nothing waiting: every count is 0 and no month is missing', async () => {
    const { owner } = await setup(1);
    expect(await dashboard(owner)).toEqual({ counts: ZERO, unbilledMonths: [] });
  });

  it('leaves out a month with nothing missing', async () => {
    const { owner, lease } = await setup(1);
    await lease(0, 'ACTIVE', { startDate: '2026-12-10' });
    const answer = await dashboard(owner);
    expect(answer.counts.rentUnbilled).toBe(1);
    expect(answer.unbilledMonths).toEqual([{ month: '2026-12', leases: 1 }]);
  });
});

describe('GET /dashboard: one today, the Owner’s', () => {
  // A minute either side of midnight, 31 Dec to 1 Jan in India, generation day 1.
  it.each([
    ['2026-12-31T18:29:00Z', { needing: 0, overdue: 0, months: ['2026-11', '2026-12'] }],
    ['2026-12-31T18:31:00Z', { needing: 1, overdue: 1, months: ['2026-12', '2027-01'] }],
  ])('%s', async (at, expected) => {
    const { lease, invoice } = await setup(2);
    await lease(0, 'NOTICE', { moveOutDate: '2026-12-31' });
    const other = await lease(1, 'ACTIVE');
    await invoice(other, { dueDate: '2026-12-31' });
    vi.setSystemTime(new Date(at));
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.com' } });
    const token = await signAccessToken({ userId: user.id, role: 'OWNER' });

    const { counts, unbilledMonths } = await dashboard(token);
    expect(counts.leasesNeedingEnding).toBe(expected.needing);
    expect(counts.overdueInvoices).toBe(expected.overdue);
    expect(unbilledMonths.map(({ month }) => month)).toEqual(expected.months);
    expect(counts).toEqual(await listTotals(token));
  });

  it('counts from one snapshot: a lease added between two counts is in none of them', async () => {
    const { owner, lease } = await setup(1);
    // The first read of the transaction fixes the snapshot; this write commits right after it.
    const real = settingsSpy.getMockImplementation()!;
    settingsSpy.mockImplementationOnce(async (db) => {
      const settings = await real(db);
      await lease(0, 'NOTICE', { moveOutDate: '2026-12-16' });
      return settings;
    });
    expect(await dashboard(owner)).toEqual({ counts: ZERO, unbilledMonths: [] });
    expect((await dashboard(owner)).counts).toMatchObject({
      leasesNeedingEnding: 1,
      rentUnbilled: 1,
    });
  });
});

describe('GET /dashboard?expiringWithinDays=', () => {
  it('counts by the number of days the page sends, 30 when it sends none', async () => {
    const { owner, lease } = await setup(4);
    await lease(0, 'ACTIVE', { endDate: '2026-12-17' }); // today
    await lease(1, 'ACTIVE', { endDate: '2026-12-24' }); // in 7
    await lease(2, 'ACTIVE', { endDate: '2027-01-16' }); // in 30
    await lease(3, 'ACTIVE', { endDate: '2027-01-17' }); // in 31
    const expiring = async (query: string) => (await dashboard(owner, query)).counts.leasesExpiring;
    expect(await expiring('')).toBe(3);
    for (const [days, leases] of [
      [0, 1],
      [6, 1],
      [7, 2],
      [30, 3],
      [31, 4],
    ] as const) {
      expect(await expiring(`?expiringWithinDays=${days}`)).toBe(leases);
      expect(await rowsOf(owner, `/leases?expiringWithinDays=${days}`)).toHaveLength(leases);
    }
  });

  it('refuses a number of days the list would refuse, and any other filter', async () => {
    const owner = await ownerToken();
    for (const query of ['?expiringWithinDays=366', '?expiringWithinDays=', '?buildingId=1']) {
      expect((await api(owner).get(`/dashboard${query}`)).status).toBe(400);
    }
  });
});

describe('GET /dashboard: who may read it', () => {
  it('a tenant is refused and told no number; so is nobody', async () => {
    const { priya, lease } = await setup(1);
    await lease(0, 'ACTIVE');
    const asTenant = await api(await tokenOf(priya)).get('/dashboard');
    expect(asTenant.status).toBe(403);
    expect(asTenant.body.counts).toBeUndefined();
    expect((await api('not-a-token').get('/dashboard')).status).toBe(401);
  });
});
