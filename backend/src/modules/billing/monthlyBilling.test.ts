import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { allocateNumber } from '../../lib/counter.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { ownerToken, wait, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { ensureRentInvoice } from '../invoices/invoices.rent.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { runMonthlyBilling } from './monthlyBilling.js';

// Piece 23: runMonthlyBilling(now), called directly (no BullMQ, no fake timers: `now` is the
// argument), against the test Postgres. Times are written in India (UTC+5:30) beside the UTC
// instant passed in.

// The real functions wrapped in vi.fn, so a test can pause or fail one call.
vi.mock('../../lib/counter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/counter.js')>();
  return { ...actual, allocateNumber: vi.fn(actual.allocateNumber) };
});
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
vi.mock('../invoices/invoices.rent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../invoices/invoices.rent.js')>();
  return { ...actual, ensureRentInvoice: vi.fn(actual.ensureRentInvoice) };
});
const counterSpy = vi.mocked(allocateNumber);
const leaseLockSpy = vi.mocked(lockLeaseForUpdate);
const ensureSpy = vi.mocked(ensureRentInvoice);

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  counterSpy.mockClear();
  leaseLockSpy.mockClear();
  ensureSpy.mockClear();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──

const RENT = 1_500_000; // leaseFixtureData's default monthlyRentPaise

const AT = {
  dec1_0030: new Date('2026-11-30T19:00:00Z'), // 1 Dec 00:30 IST
  dec4_1200: new Date('2026-12-04T06:30:00Z'), // 4 Dec 12:00 IST
  dec4_2345: new Date('2026-12-04T18:15:00Z'), // 4 Dec 23:45 IST
  dec5_0015: new Date('2026-12-04T18:45:00Z'), // 5 Dec 00:15 IST (still 4 Dec in UTC)
  dec5_0030: new Date('2026-12-04T19:00:00Z'), // 5 Dec 00:30 IST (still 4 Dec in UTC)
  dec10_1200: new Date('2026-12-10T06:30:00Z'), // 10 Dec 12:00 IST
  nov30_2345: new Date('2026-11-30T18:15:00Z'), // 30 Nov 23:45 IST
  dec1_0015: new Date('2026-11-30T18:45:00Z'), // 1 Dec 00:15 IST
};

const ZERO = { created: 0, exists: 0, notBillable: 0, skipped: 0, failed: 0 };

// The Owner, n flats, Priya. `lease(i, status, fixture)` puts a lease of hers on flat i.
async function setup(flatCount = 1) {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, flatCount);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const lease = (i: number, status: LeaseStatus, fixture: LeaseFixture = {}) =>
    addLeaseWithRoster(flats[i]!, status, [{ tenantId: priya, role: 'PRIMARY' }], {
      endDate: '2027-11-30',
      ...fixture,
    });
  return { flats, lease };
}

function settings(invoiceGenerationDay: number, invoiceDueDay: number, timezone = 'Asia/Kolkata') {
  return prisma.appSettings.create({
    data: {
      businessName: 'Test Properties',
      businessAddress: 'Somewhere',
      invoiceGenerationDay,
      invoiceDueDay,
      timezone,
    },
  });
}

// A RENT invoice already issued for the month starting `periodStart` (numbers from 901, so
// they never clash with the Counter's).
function rentInvoice(
  leaseId: string,
  n: number,
  periodStart: string,
  status: 'ISSUED' | 'VOID' = 'ISSUED',
) {
  return addInvoice(leaseId, n, { type: 'RENT', status, periodStart, periodEnd: periodStart });
}

// Each lease's RENT invoices: [period start, total, issue date, due date], oldest first.
async function rentOf(leaseId: string) {
  const rows = await prisma.invoice.findMany({
    where: { leaseId, type: 'RENT' },
    orderBy: { periodStart: 'asc' },
  });
  return rows.map((r) => [
    r.periodStart?.toISOString().slice(0, 10),
    r.totalPaise,
    r.issueDate.toISOString().slice(0, 10),
    r.dueDate.toISOString().slice(0, 10),
  ]);
}

// ── The job ──

describe('runMonthlyBilling', () => {
  it('on the generation day: bills every live lease for this month as SYSTEM, and logs counts only', async () => {
    const { lease } = await setup(3);
    const full = await lease(0, 'ACTIVE');
    const leaving = await lease(1, 'NOTICE', { moveOutDate: '2026-12-20' });
    const late = await lease(2, 'ACTIVE', { startDate: '2026-12-20' });
    // November billed for the two older leases, so last month has no gap.
    await rentInvoice(full, 901, '2026-11-01');
    await rentInvoice(leaving, 902, '2026-11-01');

    const run = await runMonthlyBilling(AT.dec1_0030);
    expect(run).toEqual({
      ran: true,
      month: '2026-12',
      previousMonthUnbilled: 0,
      ...ZERO,
      created: 3,
    });
    expect(await rentOf(full)).toEqual([
      ['2026-11-01', 1_000_000, '2026-12-01', '2026-12-05'], // the fixture
      ['2026-12-01', RENT, '2026-12-01', '2026-12-05'], // due on the due day (D9)
    ]);
    expect((await rentOf(leaving))[1]).toEqual(['2026-12-01', 967_742, '2026-12-01', '2026-12-05']); // 20 of 31 days
    expect(await rentOf(late)).toEqual([['2026-12-20', 580_645, '2026-12-01', '2026-12-05']]); // 12 of 31 days

    const audits = await prisma.auditLog.findMany({ where: { action: 'INVOICE_ISSUED' } });
    expect(audits).toHaveLength(3);
    for (const audit of audits) {
      expect(audit).toMatchObject({ actorType: 'SYSTEM', actorUserId: null, ip: null });
    }
    expect(logSpy.mock.calls).toEqual([
      [
        'Monthly billing',
        {
          ran: true,
          month: '2026-12',
          previousMonthUnbilled: 0,
          ...ZERO,
          created: 3,
          ms: expect.any(Number),
        },
      ],
    ]);
    expect(JSON.stringify(logSpy.mock.calls)).not.toMatch(/Priya|priya@/);
  });

  it('bills no DRAFT, CANCELLED, ENDED, next-month or already-moved-out lease', async () => {
    const { lease } = await setup(5);
    await lease(0, 'DRAFT');
    await lease(1, 'CANCELLED');
    await lease(2, 'ENDED', { moveOutDate: '2026-11-30' });
    await lease(3, 'ACTIVE', { startDate: '2027-01-05' });
    await lease(4, 'NOTICE', { moveOutDate: '2026-11-20' }); // left; not yet ended (piece 26)

    const run = await runMonthlyBilling(AT.dec1_0030);
    // Nothing billed. The NOTICE lease's 1–20 Nov is unbilled, so the read-only count shows it.
    expect(run).toEqual({ ran: true, month: '2026-12', previousMonthUnbilled: 1, ...ZERO });
    expect(await prisma.invoice.count()).toBe(0);
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it('before the generation day: does nothing and says why', async () => {
    const { lease } = await setup();
    await settings(5, 9);
    await lease(0, 'ACTIVE');

    expect(await runMonthlyBilling(AT.dec4_1200)).toEqual({
      ran: false,
      reason: 'BEFORE_GENERATION_DAY',
      month: '2026-12',
      generationDay: 5,
    });
    expect(await prisma.invoice.count()).toBe(0);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('a catch-up later in the month: issued today, due after the full offset (D9)', async () => {
    const { lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');

    await runMonthlyBilling(AT.dec10_1200);
    expect(await rentOf(leaseId)).toEqual([['2026-12-01', RENT, '2026-12-10', '2026-12-14']]);
  });

  it('decides the day in India: 23:45 on the 4th bills nothing, 00:15 on the 5th bills', async () => {
    const { lease } = await setup();
    await settings(5, 9);
    const leaseId = await lease(0, 'ACTIVE');

    expect((await runMonthlyBilling(AT.dec4_2345)).ran).toBe(false);
    const run = await runMonthlyBilling(AT.dec5_0015); // still the 4th in UTC
    expect(run).toMatchObject({ ran: true, created: 1 });
    expect(await rentOf(leaseId)).toEqual([['2026-12-01', RENT, '2026-12-05', '2026-12-09']]);
  });

  it('crossing a month in India: 23:45 on 30 Nov bills November, 00:15 on 1 Dec bills December', async () => {
    const { lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE', { startDate: '2026-10-01' });

    // October was never billed: the read-only count notices it, and the job leaves it.
    expect(await runMonthlyBilling(AT.nov30_2345)).toMatchObject({
      month: '2026-11',
      created: 1,
      previousMonthUnbilled: 1,
    });
    expect(await runMonthlyBilling(AT.dec1_0015)).toMatchObject({
      month: '2026-12',
      created: 1,
      previousMonthUnbilled: 0,
    });
    expect((await rentOf(leaseId)).map((r) => r[0])).toEqual(['2026-11-01', '2026-12-01']);
  });

  it('uses the Owner`s time zone from the settings, not India`s', async () => {
    const { lease } = await setup();
    await settings(5, 9, 'UTC');
    await lease(0, 'ACTIVE');

    // 00:30 on the 5th in India, but still the 4th in the Owner's zone (UTC).
    expect(await runMonthlyBilling(AT.dec5_0030)).toMatchObject({ ran: false, generationDay: 5 });
  });

  it('bills only the current month; missed months are counted, not billed', async () => {
    const { lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE', { startDate: '2026-09-15' });

    const run = await runMonthlyBilling(AT.dec10_1200);
    expect(run).toMatchObject({ created: 1, previousMonthUnbilled: 1 }); // November missing
    expect((await rentOf(leaseId)).map((r) => r[0])).toEqual(['2026-12-01']);
  });

  it('is idempotent: a second run, an invoice from activation or a waived (VOID) month bills nothing', async () => {
    const { lease } = await setup(3);
    await lease(0, 'ACTIVE');
    const activated = await lease(1, 'ACTIVE');
    const waived = await lease(2, 'ACTIVE');
    await rentInvoice(activated, 901, '2026-12-01');
    await rentInvoice(waived, 902, '2026-12-01', 'VOID');

    expect(await runMonthlyBilling(AT.dec1_0030)).toMatchObject({ ...ZERO, created: 1 });
    const counter = await prisma.counter.findMany();
    const audits = await prisma.auditLog.count();

    expect(await runMonthlyBilling(AT.dec1_0030)).toMatchObject(ZERO);
    expect(await prisma.counter.findMany()).toEqual(counter);
    expect(await prisma.auditLog.count()).toBe(audits);
    expect(await prisma.invoice.count({ where: { type: 'RENT' } })).toBe(3);
  });

  it('pays the new invoice from credit waiting on the lease, as SYSTEM', async () => {
    const { lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    await addCredit(leaseId, 500_000);

    expect(await runMonthlyBilling(AT.dec1_0030)).toMatchObject({ ...ZERO, created: 1 });

    const invoice = await prisma.invoice.findFirstOrThrow({ where: { leaseId } });
    expect(invoice).toMatchObject({ status: 'PARTIALLY_PAID', paidPaise: 500_000 });
    await expectLedgerConsistent(leaseId);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'INVOICE_ISSUED' } });
    expect(audit).toMatchObject({
      actorType: 'SYSTEM',
      after: { creditApplied: [{ invoiceId: invoice.id, amountPaise: 500_000 }] },
    });
  });

  it('one lease failing rolls back only that lease; the next run bills it', async () => {
    const { lease } = await setup(3);
    const ids = [
      await lease(0, 'ACTIVE'),
      await lease(1, 'ACTIVE'),
      await lease(2, 'ACTIVE'),
    ].sort();
    // The first lease, in id order, fails inside Postgres, not just in JavaScript: a failed
    // statement aborts its transaction. With one transaction per lease that loses this lease
    // only; a transaction shared by all leases would lose the other two as well.
    ensureSpy.mockImplementationOnce(async (tx) => {
      await tx.$queryRaw`SELECT 1/0`;
      throw new Error('unreachable: SELECT 1/0 fails first');
    });

    expect(await runMonthlyBilling(AT.dec1_0030)).toMatchObject({ ...ZERO, created: 2, failed: 1 });
    expect(await rentOf(ids[0]!)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [
        'Monthly billing: lease failed',
        { leaseId: ids[0], error: expect.stringContaining('division by zero') },
      ],
    ]);

    expect(await runMonthlyBilling(AT.dec1_0030)).toMatchObject({ ...ZERO, created: 1 });
    expect(await rentOf(ids[0]!)).toHaveLength(1);
  });

  it('re-checks the status under the lock: a lease ended meanwhile is skipped', async () => {
    const { lease } = await setup(2);
    const [first, second] = [await lease(0, 'ACTIVE'), await lease(1, 'ACTIVE')].sort();
    const real = await vi.importActual<typeof import('../leases/leases.locks.js')>(
      '../leases/leases.locks.js',
    );
    const locked = pauseAfter(leaseLockSpy, real.lockLeaseForUpdate);

    const run = track(runMonthlyBilling(AT.dec1_0030));
    await locked; // the first lease is locked; the second was listed as ACTIVE
    await prisma.lease.update({
      where: { id: second! },
      data: {
        status: 'ENDED',
        moveOutDate: fromDateOnly('2026-12-31'),
        endedAt: new Date(),
        endReason: 'MOVED_OUT',
      },
    });

    expect(await run.promise).toMatchObject({ ...ZERO, created: 1, skipped: 1 });
    expect(await rentOf(first!)).toHaveLength(1);
    expect(await rentOf(second!)).toEqual([]);
  });

  it('R-job: two runs at once bill each lease once; the second finds the first`s invoice', async () => {
    const { lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    const real =
      await vi.importActual<typeof import('../../lib/counter.js')>('../../lib/counter.js');
    // Paused after it found no invoice and took number 1, just before it inserts.
    const numbered = pauseAfter(counterSpy, real.allocateNumber);

    const first = track(runMonthlyBilling(AT.dec1_0030));
    await numbered;
    const second = track(runMonthlyBilling(AT.dec1_0030));
    await wait(200);
    expect(second.isDone()).toBe(false); // waiting on the Lease lock

    expect(await first.promise).toMatchObject({ ...ZERO, created: 1 });
    expect(await second.promise).toMatchObject({ ...ZERO, exists: 1 });
    expect(await rentOf(leaseId)).toHaveLength(1);
    expect(await prisma.counter.findMany()).toEqual([
      expect.objectContaining({ key: 'INVOICE:2026', value: 1 }),
    ]);
  });
});
