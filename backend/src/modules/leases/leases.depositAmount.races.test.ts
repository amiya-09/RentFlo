import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { createLease, flatsOnOneFloor, leaseBody, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readDepositChange } from '../deposits/deposits.reads.js';

// Piece 28e's race, run 10× on the real code and 10× on a mutant without the lock it's about
// (ARCHITECTURE §5 "Changing the deposit"). NOW is 12:00 on 20 Nov 2026 in India. Priya's
// lease has a ₹60,000 deposit invoice with nothing paid on it.
//
// The change is paused right after it reads the lease, its deposit and the open invoice
// under its lock (readDepositChange), before its first write.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../deposits/deposits.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../deposits/deposits.reads.js')>();
  return { ...actual, readDepositChange: vi.fn(actual.readDepositChange) };
});
const realReads = await vi.importActual<typeof import('../deposits/deposits.reads.js')>(
  '../deposits/deposits.reads.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-20T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('races', () => {
  it('R-depamt: a payment on the open deposit invoice waits for the change, then finds it VOID', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const created = await createLease(
      owner,
      leaseBody(flatId!, priya, {
        startDate: '2026-11-01',
        endDate: '2027-10-31',
        monthlyRentPaise: 3_100_000,
        depositPaise: 6_000_000,
      }),
    );
    const leaseId: string = created.body.lease.id;
    expect((await api(owner).post(`/leases/${leaseId}/activate`, {})).status).toBe(200);
    const depositInvoice = await prisma.invoice.findFirstOrThrow({
      where: { leaseId, type: 'DEPOSIT' },
    });
    const read = pauseAfter(vi.mocked(readDepositChange), realReads.readDepositChange);

    const change = track(
      api(owner).post(`/leases/${leaseId}/deposit-amount`, {
        depositPaise: 5_000_000,
        reason: 'Billed ₹10,000 too much',
      }),
    );
    await read;
    const payment = track(
      api(owner).post(`/invoices/${depositInvoice.id}/payments`, {
        method: 'CASH',
        amountPaise: 2_000_000,
        paidOn: '2026-11-20',
        payerTenantId: priya,
        requestId: randomUUID(),
      }),
    );
    const [changed, paid] = [await change.promise, await payment.promise];

    // Change first: the payment waited on the lease, then found the invoice VOID. (Payment
    // first is "part paid" in leases.depositAmount.routes.test.ts: it's counted in what's held.)
    expect([changed.status, paid.status], JSON.stringify([changed.body, paid.body])).toEqual([
      200, 409,
    ]);
    expect(paid.body.error.message).toBe(
      `${depositInvoice.number} is VOID, so it can't take a payment.`,
    );
    expect(await prisma.payment.count({ where: { invoiceId: depositInvoice.id } })).toBe(0);
    await expectLedgerConsistent(leaseId);
  });
});
