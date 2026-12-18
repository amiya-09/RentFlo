import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { settledLease, settlementLease } from '../../test/depositHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { findRefundReplay } from '../refunds/refunds.checks.js';
import { readSettlement } from './deposits.reads.js';

// Piece 27c's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about. NOW is 12:00 on 17 Dec in India; every lease here has been ended through the API.
//
// A request is paused right after the read it decides from, before its first write: once it
// has written a row, that write holds the row by itself and would hide a missing lock.

vi.mock('./deposits.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./deposits.reads.js')>();
  return { ...actual, readSettlement: vi.fn(actual.readSettlement) };
});
vi.mock('../refunds/refunds.checks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../refunds/refunds.checks.js')>();
  return { ...actual, findRefundReplay: vi.fn(actual.findRefundReplay) };
});
const realReads =
  await vi.importActual<typeof import('./deposits.reads.js')>('./deposits.reads.js');
const realChecks = await vi.importActual<typeof import('../refunds/refunds.checks.js')>(
  '../refunds/refunds.checks.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

describe('races', () => {
  it('R-ref2: two refunds that together exceed the deposit: the second sees what is left', async () => {
    const s = await settlementLease({ roommate: true });
    await s.end();
    // The first refund reads the deposit twice: for its status, and again after applying
    // waiting credit, to check the amount against. It pauses after the second read.
    vi.mocked(readSettlement).mockImplementationOnce(realReads.readSettlement);
    const read = pauseAfter(vi.mocked(readSettlement), realReads.readSettlement);

    const a = track(s.refund(4_000_000));
    await read;
    const b = track(s.refund(4_000_000, { payeeTenantId: s.rahul }));
    const [ra, rb] = [await a.promise, await b.promise];

    expect([ra.status, rb.status]).toEqual([201, 400]);
    expect(rb.body.error.details).toEqual([
      { path: ['amountPaise'], message: 'The deposit has ₹20,000 left.' },
    ]);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 2_000_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('R-refdup: one refund sent twice at once: the second waits, then gets the first back', async () => {
    const s = await settlementLease();
    await s.end();
    const body = s.refundBody(1_000_000);
    const post = async () => api(s.owner).post(`/deposits/${await s.depositId()}/refunds`, body);
    const read = pauseAfter(vi.mocked(readSettlement), realReads.readSettlement);

    const a = track(post());
    await read;
    const b = track(post());
    const [ra, rb] = [await a.promise, await b.promise];

    expect([ra.status, rb.status]).toEqual([201, 200]);
    expect(rb.body.refundId).toBe(ra.body.refundId);
    expect(await prisma.depositTransaction.count({ where: { type: 'REFUND' } })).toBe(1);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 5_000_000]);
  });

  it('R-refarch: archiving the recipient waits for a credit refund, then finds nothing owed', async () => {
    const s = await settledLease();
    await s.creditNote(s.november, 200_000); // credit with nowhere to go
    const read = pauseAfter(vi.mocked(findRefundReplay), realChecks.findRefundReplay);

    const refund = track(s.refundCredit(200_000));
    await read;
    const archive = track(api(s.owner).post(`/tenants/${s.priya}/archive`, {}));
    const [a, b] = [await refund.promise, await archive.promise];

    // The refund holds Priya's Tenant row FOR SHARE, so the archive queues behind it and its
    // guard sees the credit refunded. Without that lock the archive would hold the Tenant and
    // wait for the Lease, while the refund's payee foreign key waits for the Tenant: a deadlock.
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(await prisma.lease.findUniqueOrThrow({ where: { id: s.leaseId } })).toMatchObject({
      creditBalancePaise: 0,
    });
    await expectLedgerConsistent(s.leaseId);
  });
});
