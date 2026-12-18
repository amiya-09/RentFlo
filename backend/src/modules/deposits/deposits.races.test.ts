import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readPayable } from '../payments/payments.reads.js';
import { readSettlement } from './deposits.reads.js';

// Piece 27b's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about. NOW is 12:00 on 17 Dec in India; every lease here has been ended through the API.
//
// A request is paused right after the read it decides from, before its first write: once it
// has written a row, that write holds the row by itself and would hide a missing lock.

vi.mock('./deposits.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./deposits.reads.js')>();
  return { ...actual, readSettlement: vi.fn(actual.readSettlement) };
});
vi.mock('../payments/payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payments/payments.reads.js')>();
  return { ...actual, readPayable: vi.fn(actual.readPayable) };
});
const realReads =
  await vi.importActual<typeof import('./deposits.reads.js')>('./deposits.reads.js');
const realPayments = await vi.importActual<typeof import('../payments/payments.reads.js')>(
  '../payments/payments.reads.js',
);

const TODAY = '2026-12-17';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Priya's lease, November and December paid, ended today with `heldPaise` in the deposit.
async function endedWith(heldPaise: number) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-11-01',
      endDate: '2027-09-30',
      monthlyRentPaise: 3_100_000,
      depositPaise: heldPaise,
    },
  );
  const november = await addInvoice(leaseId, 911, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: 3_100_000,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
  });
  await addInvoice(leaseId, 912, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: 1_700_000,
    periodStart: '2026-12-01',
    periodEnd: TODAY,
  });
  await addInvoice(leaseId, 901, { type: 'DEPOSIT', status: 'PAID', totalPaise: heldPaise });
  const ended = await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: TODAY });
  expect(ended.status).toBe(200);
  const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });

  const charge = async (amountPaise: number) => {
    const res = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Damages', amountPaise }],
    });
    expect(res.status).toBe(201);
    return res.body.invoice.id as string;
  };
  const deduct = (invoiceId: string, amountPaise: number) =>
    api(owner).post(`/deposits/${depositId}/deductions`, {
      invoiceId,
      amountPaise,
      requestId: randomUUID(),
    });
  return { owner, priya, leaseId, depositId, november, charge, deduct };
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

describe('races', () => {
  it('R-ded2: two deductions that together exceed the deposit: the second sees what is left', async () => {
    const s = await endedWith(1_000_000);
    const [first, second] = [await s.charge(800_000), await s.charge(800_000)];
    // The first deduction reads the deposit twice: before applying waiting credit, and again to
    // check the amount against. It pauses after the second read, the one the check uses.
    vi.mocked(readSettlement).mockImplementationOnce(realReads.readSettlement);
    const read = pauseAfter(vi.mocked(readSettlement), realReads.readSettlement);

    const a = track(s.deduct(first, 800_000));
    await read;
    const b = track(s.deduct(second, 800_000));
    const [ra, rb] = [await a.promise, await b.promise];

    expect([ra.status, rb.status]).toEqual([201, 400]);
    expect(rb.body.error.details).toEqual([
      { path: ['amountPaise'], message: 'The deposit has ₹2,000 left.' },
    ]);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 200_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('R-dedpay: a payment on the invoice being deducted waits, then becomes credit swept back', async () => {
    const s = await endedWith(6_000_000);
    const painting = await s.charge(500_000);
    const read = pauseAfter(vi.mocked(readPayable), realPayments.readPayable);

    const deduction = track(s.deduct(painting, 500_000));
    await read;
    const payment = track(
      api(s.owner).post(`/invoices/${painting}/payments`, {
        method: 'CASH',
        amountPaise: 500_000,
        paidOn: TODAY,
        payerTenantId: s.priya,
        requestId: randomUUID(),
      }),
    );
    const [a, b] = [await deduction.promise, await payment.promise];

    expect([a.status, b.status]).toEqual([201, 201]);
    // The deduction paid the invoice, so all of the cash was excess: credit, swept straight
    // back into the deposit being settled.
    expect(b.body.payment).toMatchObject({ appliedPaise: 0, creditedPaise: 500_000 });
    expect(b.body.credit.sweptPaise).toBe(500_000);
    const row = await prisma.invoice.findUniqueOrThrow({ where: { id: painting } });
    expect([row.status, row.paidPaise]).toEqual(['PAID', 500_000]);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 6_000_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('R-setcn: a credit note waits for the settle, then its credit stays on the lease', async () => {
    const s = await endedWith(500_000);
    await s.deduct(await s.charge(500_000), 500_000); // nothing held now
    const read = pauseAfter(vi.mocked(readSettlement), realReads.readSettlement);

    const settle = track(api(s.owner).post(`/deposits/${s.depositId}/settle`, {}));
    await read;
    const note = track(
      api(s.owner).post(`/invoices/${s.november}/credit-notes`, {
        amountPaise: 200_000,
        reason: 'No water for two days',
      }),
    );
    const [a, b] = [await settle.promise, await note.promise];

    expect([a.status, b.status]).toEqual([200, 201]);
    // A finished settlement isn't reopened: the credit waits on the lease for a refund.
    expect(b.body.credit).toMatchObject({ balancePaise: 200_000, sweptPaise: 0 });
    expect(await depositOf(s.leaseId)).toEqual(['SETTLED', 0]);
    await expectLedgerConsistent(s.leaseId);
  });
});
