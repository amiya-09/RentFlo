import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, creditOn } from '../../test/depositHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { finish, onlineLease, throughRazorpay } from '../../test/razorpayRefundHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';

// Piece 38a's race. Run 10× on the real code and 10× on mutants without the guard it's about
// (ARCHITECTURE §5 "Refunds through Razorpay"). NOW is 12:00 on 17 Dec in India.

// The real lock wrapped in vi.fn, so a test can pause a request right after taking it.
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const realLocks = await vi.importActual<typeof import('../leases/leases.locks.js')>(
  '../leases/leases.locks.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('races', () => {
  it('R-rfin: the webhook and the poll report one failure at once: undone once', async () => {
    const s = await onlineLease();
    await s.end();
    expect((await s.refund(DEPOSIT)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    await s.creditNote(s.november, 300_000);
    const id = await throughRazorpay('CREDIT', await s.refundCredit(300_000), s.sourceId);
    const report = { status: 'failed', razorpayRefundId: 'rfnd_R', reason: 'Bank down' } as const;

    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
    const webhook = track(finish(id, report));
    await locked; // the webhook holds the Lease lock and hasn't read the refund yet
    const poll = track(finish(id, report));
    await wait(200);
    expect(poll.isDone(), 'the poll waits for the lock').toBe(false);

    const outcomes = await Promise.all([webhook.promise, poll.promise]);
    expect(outcomes).toEqual([{ outcome: 'FAILED' }, { outcome: 'UNCHANGED' }]);
    const reversals = await prisma.creditTransaction.count({
      where: { leaseId: s.leaseId, type: 'REFUND_REVERSAL' },
    });
    expect(reversals).toBe(1);
    expect(await creditOn(s.leaseId)).toBe(300_000);
    expect(await prisma.auditLog.count({ where: { action: 'RAZORPAY_REFUND_FAILED' } })).toBe(1);
    await expectLedgerConsistent(s.leaseId);
  });
});
