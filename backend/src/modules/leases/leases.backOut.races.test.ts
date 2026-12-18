import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';
import { readMoveOut } from './leases.end.reads.js';

// Piece 28d's race, run 10× on the real code and 10× on a mutant without the lock it's about
// (ARCHITECTURE §5 "Backing out before the start"). NOW is 12:00 on 1 Dec 2026 in India, the
// start day of Priya's lease on flat 101: the monthly job is due to bill December, and she
// can still back out.
//
// The back-out is paused right after it reads the lease under its lock (readMoveOut), before
// its first write: once it has written the row, the write alone would hold it and hide a
// missing FOR UPDATE.

vi.mock('./leases.end.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.end.reads.js')>();
  return { ...actual, readMoveOut: vi.fn(actual.readMoveOut) };
});
const realReads =
  await vi.importActual<typeof import('./leases.end.reads.js')>('./leases.end.reads.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T06:30:00.000Z'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined); // the job's summary line
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('races', () => {
  it('R-backjob: the monthly job waits for the back-out, then skips the ended lease', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const leaseId = await addLeaseWithRoster(
      flatId!,
      'ACTIVE',
      [{ tenantId: priya, role: 'PRIMARY' }],
      { startDate: '2026-12-01', endDate: '2027-11-30', monthlyRentPaise: 3_100_000 },
    );
    const read = pauseAfter(vi.mocked(readMoveOut), realReads.readMoveOut);

    const backOut = track(api(owner).post(`/leases/${leaseId}/back-out`, {}));
    await read;
    const job = track(runMonthlyBilling(new Date())); // lists the lease while it's ACTIVE
    const [backedOut, run] = [await backOut.promise, await job.promise];

    // Back-out first: the job waited on the lease, found it ENDED and billed nothing. (Job
    // first is a test in leases.backOut.routes.test.ts: December is billed, then credited.)
    expect(backedOut.status).toBe(200);
    expect(run).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    expect(await prisma.invoice.count({ where: { leaseId } })).toBe(0);
    await expectLedgerConsistent(leaseId);
  });
});
