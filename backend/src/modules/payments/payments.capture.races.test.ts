import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare } from '../../lib/tenantLocks.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { capture, fail } from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readMoveOut } from '../leases/leases.end.reads.js';
import { lockPayment, readPayable } from './payments.reads.js';

// Piece 31b's races. Each was run 10× on the real code and 10× on mutants without the guard
// it's about (ARCHITECTURE §5 "Online payments"). NOW is 12:00 on 10 Dec in India.

// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return {
    ...actual,
    readPayable: vi.fn(actual.readPayable),
    lockPayment: vi.fn(actual.lockPayment),
  };
});
vi.mock('../leases/leases.end.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.end.reads.js')>();
  return { ...actual, readMoveOut: vi.fn(actual.readMoveOut) };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare) };
});
const real = await vi.importActual<typeof import('./payments.reads.js')>('./payments.reads.js');
const realEnd = await vi.importActual<typeof import('../leases/leases.end.reads.js')>(
  '../leases/leases.end.reads.js',
);
const realLocks = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
  '../../lib/tenantLocks.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const members = [{ tenantId: priya, role: 'PRIMARY' as const }];
  const leaseId = await addLeaseWithRoster(flatId!, status, members, fixture);
  return { owner, priya, leaseId };
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function creditOf(leaseId: string) {
  return (await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).creditBalancePaise;
}

describe('races', () => {
  it('R-cap2: one capture reported twice at once is applied once, with one receipt', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: 2_000_000 });
    const id = await addPendingPayment(invoiceId, 1_000_000);
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const webhook = track(capture(id));
    await read;
    const callback = track(capture(id));
    const outcomes = [await webhook.promise, await callback.promise].map((r) => r.outcome);

    expect(outcomes.sort()).toEqual(['ALREADY_APPLIED', 'APPLIED']);
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 1_000_000]);
    const counter = await prisma.counter.findUniqueOrThrow({ where: { key: 'RECEIPT:2026' } });
    expect(counter.value).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_SUCCEEDED' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  it('R-capfail A: a payment being captured can`t be failed', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await addCredit(leaseId, 400_000); // would take the payment's place if it were failed
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const captured = track(capture(id));
    await read;
    const failed = track(fail(id));
    expect([await captured.promise, await failed.promise]).toEqual([
      { outcome: 'APPLIED', receiptNumber: 'RCPT-2026-000001', appliedPaise: 1_000_000 },
      { outcome: 'NOT_PENDING', status: 'SUCCEEDED' },
    ]);
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await creditOf(leaseId)).toBe(400_000);
    await expectLedgerConsistent(leaseId);
  });

  it('R-capfail B: a capture waits for the failure, then is a late one', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await addCredit(leaseId, 400_000);
    const read = pauseAfter(vi.mocked(lockPayment), real.lockPayment);

    const failed = track(fail(id));
    await read;
    const captured = track(capture(id));
    expect([await failed.promise, await captured.promise]).toEqual([
      { outcome: 'FAILED' },
      // The waiting credit paid ₹4,000 first, so ₹4,000 of this became credit.
      { outcome: 'APPLIED', receiptNumber: 'RCPT-2026-000001', appliedPaise: 600_000 },
    ]);
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await creditOf(leaseId)).toBe(400_000);
    await expectLedgerConsistent(leaseId);
  });

  // ₹20,000 of the ₹60,000 deposit is paid; a ₹40,000 payment for the rest had failed.
  async function lateDeposit() {
    const { owner, leaseId } = await setup('ACTIVE', {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      monthlyRentPaise: 3_100_000,
      depositPaise: 6_000_000,
    });
    await addInvoice(leaseId, 911, {
      type: 'RENT',
      status: 'PAID',
      totalPaise: 1_000_000,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-10',
    });
    const invoiceId = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: 6_000_000,
      paidPaise: 2_000_000,
    });
    const id = await addPendingPayment(invoiceId, 4_000_000);
    await fail(id);
    const end = () => api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-10' });
    const deposit = async () => {
      const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
      return [row.status, row.balancePaise];
    };
    return { leaseId, invoiceId, id, end, deposit };
  }

  it('R-capend A: the end waits for a late capture, which is collected into the deposit', async () => {
    const { leaseId, invoiceId, id, end, deposit } = await lateDeposit();
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const captured = track(capture(id));
    await read;
    const ended = track(end());
    expect(await captured.promise).toMatchObject({ outcome: 'APPLIED', appliedPaise: 4_000_000 });
    expect((await ended.promise).status).toBe(200);
    expect(await stateOf(invoiceId)).toEqual(['PAID', 6_000_000]);
    expect(await deposit()).toEqual(['IN_SETTLEMENT', 6_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('R-capend B: a late capture waits for the end, then joins the deposit as credit', async () => {
    const { leaseId, invoiceId, id, end, deposit } = await lateDeposit();
    const read = pauseAfter(vi.mocked(readMoveOut), realEnd.readMoveOut);

    const ended = track(end());
    await read;
    const captured = track(capture(id));
    expect((await ended.promise).status).toBe(200);
    expect(await captured.promise).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await stateOf(invoiceId)).toEqual(['CLOSED', 2_000_000]);
    expect(await deposit()).toEqual(['IN_SETTLEMENT', 6_000_000]); // the same ₹60,000
    await expectLedgerConsistent(leaseId);
  });

  // An ended lease that owes nothing, and a failed payment whose money is about to arrive.
  async function latePaymentOfLeaver() {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await fail(id);
    await capture(await addPendingPayment(invoiceId, 1_000_000));
    return { leaseId, id, archive: () => api(owner).post(`/tenants/${priya}/archive`, {}) };
  }

  it('R-caparch A: archiving the payer waits for the capture, then is refused', async () => {
    const { leaseId, id, archive } = await latePaymentOfLeaver();
    // Right after the Lease lock: a capture that went on to lock the Tenant would deadlock.
    const locked = pauseAfter(vi.mocked(lockPayment), real.lockPayment);

    const captured = track(capture(id));
    await locked;
    const archived = track(archive()); // holds the Tenant, wants the Lease
    expect(await captured.promise).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    const res = await archived.promise;
    expect([res.status, res.body.error.code]).toEqual([409, 'ARCHIVE_BLOCKED']);
    expect(await creditOf(leaseId)).toBe(1_000_000);
  });

  it('R-caparch B: a capture waits for the archive, and still succeeds', async () => {
    const { leaseId, id, archive } = await latePaymentOfLeaver();
    const locked = pauseAfter(
      vi.mocked(lockLeasesOfTenantForShare),
      realLocks.lockLeasesOfTenantForShare,
    );

    const archived = track(archive());
    await locked;
    const captured = track(capture(id));
    expect((await archived.promise).status).toBe(200);
    expect(await captured.promise).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await creditOf(leaseId)).toBe(1_000_000); // to be refunded to her, archived or not
  });
});
