import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, TODAY, settlementLease } from '../../test/depositHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readReversal } from './payments.reads.js';

// Piece 27d's race, run 10× on the real code and 10× on a mutant without the reversal's Lease
// lock. NOW is 12:00 on 17 Dec in India; the lease is ended through the API.

vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return { ...actual, readReversal: vi.fn(actual.readReversal) };
});
const real = await vi.importActual<typeof import('./payments.reads.js')>('./payments.reads.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('races', () => {
  it('R-corrref: reversing a deposit payment vs refunding the same money: one wins', async () => {
    const s = await settlementLease({ depositPaid: 0 });
    const paid = await api(s.owner).post(`/invoices/${s.depositInvoice!}/payments`, {
      method: 'CASH',
      amountPaise: DEPOSIT,
      paidOn: TODAY,
      payerTenantId: s.priya,
      requestId: randomUUID(),
    });
    expect(paid.status).toBe(201);
    await s.end();
    // Paused after it read the deposit's balance (₹60,000, all of it to take back).
    const read = pauseAfter(vi.mocked(readReversal), real.readReversal);

    const reversal = track(
      api(s.owner).post(`/payments/${paid.body.payment.id}/reverse`, { reason: 'Typo' }),
    );
    await read;
    const refund = track(s.refund(DEPOSIT));
    const [a, b] = [await reversal.promise, await refund.promise];

    // The refund waited for the Lease, then found nothing left to refund.
    expect([a.status, b.status]).toEqual([200, 400]);
    expect(b.body.error.details).toEqual([
      { path: ['amountPaise'], message: 'The deposit has ₹0 left.' },
    ]);
    const deposit = await prisma.deposit.findUniqueOrThrow({ where: { leaseId: s.leaseId } });
    expect([deposit.status, deposit.balancePaise]).toEqual(['IN_SETTLEMENT', 0]);
    await expectLedgerConsistent(s.leaseId);
  });
});
