import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { ACTIVATED_AT, DEPOSIT, endRenewal, renewedLease } from '../../test/chainHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { readPayable } from '../payments/payments.reads.js';

// Piece 28c's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about (ARCHITECTURE §5 "After a renewal"). The chain is chainHelpers.ts': Priya's lease
// 1 to 30 Nov with ₹10,000 of November still owed, renewed from 1 Dec, activated on 20 Nov;
// the renewal ended on 31 Dec, so its ₹60,000 deposit is being settled.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../payments/payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payments/payments.reads.js')>();
  return { ...actual, readPayable: vi.fn(actual.readPayable) };
});
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const realPayments = await vi.importActual<typeof import('../payments/payments.reads.js')>(
  '../payments/payments.reads.js',
);
const realLocks = await vi.importActual<typeof import('../leases/leases.locks.js')>(
  '../leases/leases.locks.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ACTIVATED_AT);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function ended() {
  const chain = await renewedLease();
  await chain.activate();
  const settlement = await endRenewal(chain);
  return { chain, settlement };
}

describe('races', () => {
  it('R-chainded: a deduction on an old-lease invoice and a payment on it queue on that lease', async () => {
    const { chain, settlement } = await ended();

    // The deduction stops once it has read November (₹10,000 owed) under its locks.
    const read = pauseAfter(vi.mocked(readPayable), realPayments.readPayable);
    const deduction = track(settlement.deduct(chain.november, 1_000_000));
    await read;
    const payment = track(chain.pay(chain.november, 1_000_000));
    const [deducted, paid] = [await deduction.promise, await payment.promise];

    // The payment waited for the old lease, then found November paid: all of it is credit,
    // which stays on the old lease (its deposit moved, so nothing sweeps it).
    expect([deducted.status, paid.status]).toEqual([201, 201]);
    expect(paid.body.payment).toMatchObject({ appliedPaise: 0, creditedPaise: 1_000_000 });
    const november = await prisma.invoice.findUniqueOrThrow({ where: { id: chain.november } });
    expect([november.status, november.paidPaise]).toEqual(['PAID', 3_100_000]);
    const old = await prisma.lease.findUniqueOrThrow({ where: { id: chain.oldId } });
    expect(old.creditBalancePaise).toBe(1_000_000);
    const deposit = await prisma.deposit.findUniqueOrThrow({ where: { leaseId: chain.renewalId } });
    expect(deposit.balancePaise).toBe(DEPOSIT - 1_000_000);
    await expectLedgerConsistent(chain.oldId);
    await expectLedgerConsistent(chain.renewalId);
  });

  it('R-chainarch: an archive of a member on both leases queues behind a chain deduction', async () => {
    const { chain, settlement } = await ended();

    // The deduction stops once it holds the old lease, before it locks the renewal. Priya is on
    // both leases, so her archive locks both FOR SHARE, in id order: the old lease first.
    const oldHeld = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
    const deduction = track(settlement.deduct(chain.november, 1_000_000));
    await oldHeld;
    const archive = track(api(chain.owner).post(`/tenants/${chain.priya}/archive`, {}));
    const [deducted, archived] = [await deduction.promise, await archive.promise];

    // Locking in opposite orders would deadlock, and Postgres would abort one of them (500).
    expect([deducted.status, archived.status]).toEqual([201, 409]);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED'); // the deposit is being settled
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: chain.priya } });
    expect(tenant.archivedAt).toBeNull();
  });
});
