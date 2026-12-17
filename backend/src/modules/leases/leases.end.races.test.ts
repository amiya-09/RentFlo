import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { allocateNumber } from '../../lib/counter.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare } from '../../lib/tenantLocks.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, wait, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';
import { readMoveOut } from './leases.end.reads.js';

// Piece 26b's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about. NOW is 12:00 on 10 Dec in India; rent is ₹31,000, so ₹1,000 a day in December.
//
// Ends are paused right after readMoveOut, before their first write: once the lease row has
// been updated, that update holds the row by itself and would hide a missing FOR UPDATE.

vi.mock('./leases.end.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.end.reads.js')>();
  return { ...actual, readMoveOut: vi.fn(actual.readMoveOut) };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare) };
});
const realReads =
  await vi.importActual<typeof import('./leases.end.reads.js')>('./leases.end.reads.js');
const realLocks = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
  '../../lib/tenantLocks.js',
);

const NOW = new Date('2026-12-10T06:30:00.000Z');
const RENT = 3_100_000;
const LAST_DAY = '2026-12-10'; // 21 unused days: ₹21,000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => undefined); // the job's summary line
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    status,
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      monthlyRentPaise: RENT,
      ...fixture,
    },
  );
  return { owner, priya, leaseId };
}

// December, billed in full and paid.
function paidDecember(leaseId: string) {
  return addInvoice(leaseId, 912, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: RENT,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
  });
}

function end(token: string, leaseId: string, moveOutDate = LAST_DAY) {
  return api(token).post(`/leases/${leaseId}/end`, { moveOutDate });
}

// The next end stops for half a second after it has read everything it decides from.
function pauseEnd() {
  return pauseAfter(vi.mocked(readMoveOut), realReads.readMoveOut);
}

async function creditedOn(invoiceId: string): Promise<number> {
  const { _sum } = await prisma.creditTransaction.aggregate({
    where: { invoiceId, type: 'CREDIT_NOTE' },
    _sum: { amountPaise: true },
  });
  return _sum.amountPaise ?? 0;
}

describe('races', () => {
  it('R-end2: a double click ends once and credits the unused days once', async () => {
    const { owner, leaseId } = await setup();
    const december = await paidDecember(leaseId);
    const read = pauseEnd();

    const first = track(end(owner, leaseId));
    await read;
    const second = track(end(owner, leaseId));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body.error.message).toBe('This lease has already ended.');
    expect(await creditedOn(december)).toBe(2_100_000);
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_ENDED' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  it('R-endcn: a credit note waits for the end, then finds only ₹10,000 left to credit', async () => {
    const { owner, leaseId } = await setup();
    const december = await paidDecember(leaseId);
    const read = pauseEnd();

    const ending = track(end(owner, leaseId));
    await read;
    const note = track(
      api(owner).post(`/invoices/${december}/credit-notes`, {
        amountPaise: 1_500_000,
        reason: 'No water for two weeks',
      }),
    );
    const [a, b] = [await ending.promise, await note.promise];

    expect([a.status, b.status]).toEqual([200, 400]);
    expect(b.body.error.details[0].message).toBe(
      'At most ₹10,000 can be credited on INV-2026-000912 (total ₹31,000, already credited ₹21,000).',
    );
    // No CHECK compares an invoice with its credit notes: the Lease lock is the only guard.
    expect(await creditedOn(december)).toBe(2_100_000);
    await expectLedgerConsistent(leaseId);
  });

  it('R-endjob: the monthly job waits for the end, then skips the lease', async () => {
    const { owner, leaseId } = await setup(); // December not billed yet
    const read = pauseEnd();

    const ending = track(end(owner, leaseId));
    await read;
    const job = track(runMonthlyBilling(NOW)); // lists the lease while it's still ACTIVE
    const [ended, run] = [await ending.promise, await job.promise];

    expect(ended.status).toBe(200);
    expect(run).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    const invoices = await prisma.invoice.findMany({ where: { leaseId } });
    expect(invoices.map((invoice) => invoice.totalPaise)).toEqual([1_000_000]); // ten days
  });

  it('R-endrenew: a renewal waits for the end, then is refused', async () => {
    const { owner, leaseId } = await setup();
    await paidDecember(leaseId);
    const read = pauseEnd();

    const ending = track(end(owner, leaseId));
    await read;
    const renewal = track(api(owner).post(`/leases/${leaseId}/renew`, {}));
    const [a, b] = [await ending.promise, await renewal.promise];

    expect([a.status, b.status]).toEqual([200, 409]);
    expect(await prisma.lease.count({ where: { previousLeaseId: leaseId } })).toBe(0);
  });

  it('R-endpay: a deposit payment waits for the end, then finds its invoice closed', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: 6_000_000 });
    const deposit = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: 6_000_000 });
    const read = pauseEnd();

    const ending = track(end(owner, leaseId));
    await read;
    const payment = track(
      api(owner).post(`/invoices/${deposit}/payments`, {
        method: 'CASH',
        amountPaise: 6_000_000,
        paidOn: '2026-12-10',
        payerTenantId: priya,
        requestId: randomUUID(),
      }),
    );
    const [a, b] = [await ending.promise, await payment.promise];

    expect([a.status, b.status]).toEqual([200, 409]);
    expect(b.body.error.code).toBe('INVALID_STATUS');
    const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    expect([row.status, row.balancePaise]).toEqual(['SETTLED', 0]);
    await expectLedgerConsistent(leaseId);
  });

  it('R-endarch: the end waits for a tenant archive, so nobody is archived owing rent', async () => {
    const { owner, priya, leaseId } = await setup(); // the end will bill ₹10,000
    // Paused once the archive holds its leases FOR SHARE, before it reads what blocks it.
    const held = pauseAfter(
      vi.mocked(lockLeasesOfTenantForShare),
      realLocks.lockLeasesOfTenantForShare,
    );

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await held;
    const ending = track(end(owner, leaseId));
    const [a, b] = [await archive.promise, await ending.promise];

    expect([a.status, b.status]).toEqual([409, 200]);
    expect(a.body.error.code).toBe('ARCHIVE_BLOCKED');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    expect(tenant.archivedAt).toBeNull();
    expect(await prisma.invoice.count({ where: { leaseId, status: 'ISSUED' } })).toBe(1);
  });

  it('R-2ctr: two transactions that each take both counters queue, never deadlock', async () => {
    // This end issues a credit note (December, billed in full) and a charge (November, billed
    // to a notice they stayed past).
    const { owner, leaseId } = await setup('NOTICE', {
      startDate: '2026-11-01',
      moveOutDate: '2026-11-20',
    });
    await addInvoice(leaseId, 911, {
      type: 'RENT',
      status: 'PAID',
      totalPaise: 2_066_667,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-20',
    });
    await paidDecember(leaseId);

    // Another transaction that obeys the rule: it has its credit note number and is about to
    // take an invoice number. If the end took INVOICE first, each would hold what the other
    // needs, and Postgres would kill one of them (40P01).
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const other = track(
      prisma.$transaction(async (tx) => {
        const note = await allocateNumber(tx, 'CREDIT_NOTE', 2026);
        holding();
        await wait(500); // long enough for the end to reach its first counter
        return [note, await allocateNumber(tx, 'INVOICE', 2026)];
      }),
    );
    await held;
    const ending = track(end(owner, leaseId, '2026-12-05'));
    const [numbers, ended] = await Promise.all([other.promise, ending.promise]);

    expect(numbers).toEqual(['CN-2026-000001', 'INV-2026-000001']);
    expect(ended.status).toBe(200);
    expect(ended.body.moveOut.creditNotes[0].number).toBe('CN-2026-000002'); // it queued
    expect(ended.body.moveOut.invoices).toHaveLength(1);
    await expectLedgerConsistent(leaseId);
  });
});
