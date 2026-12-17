import { beforeEach, describe, expect, it } from 'vitest';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  invoiceNumber,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { applyLeaseCredit } from './credit.apply.js';

// Piece 24: applyLeaseCredit called directly, under the Lease lock its callers hold.
// Invoices are ₹10,000 (1,000,000 paise) unless a test says otherwise.

const TODAY = fromDateOnly('2026-12-10');
let leaseId: string;
let flatIds: string[];

beforeEach(async () => {
  flatIds = await flatsOnOneFloor(await ownerToken(), 2);
  leaseId = await addLeaseWithRoster(flatIds[0]!, 'ACTIVE', []);
});

function apply(first?: string) {
  const options = first === undefined ? { today: TODAY } : { today: TODAY, first };
  return prisma.$transaction(async (tx) => {
    await lockLeaseForUpdate(tx, leaseId);
    return applyLeaseCredit(tx, leaseId, options);
  });
}

// [status, paidPaise] of each invoice.
async function stateOf(...ids: string[]) {
  const rows = await prisma.invoice.findMany({ where: { id: { in: ids } } });
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id);
    return [row?.status, row?.paidPaise];
  });
}

// Only on an ended lease whose deposit is being settled (credit.late.routes.test.ts).
const NOT_SWEPT = { sweptPaise: 0, sweep: null };

describe('applyLeaseCredit', () => {
  it('does nothing without credit', async () => {
    const invoice = await addInvoice(leaseId, 1);
    expect(await apply()).toEqual({ applied: [], balancePaise: 0, ...NOT_SWEPT });
    expect(await stateOf(invoice)).toEqual([['ISSUED', 0]]);
    expect(await prisma.payment.count()).toBe(0);
  });

  it('pays the oldest due first, each with a CREDIT payment and an APPLIED row', async () => {
    // Created in the opposite order to their due dates, so creation order would be wrong.
    const later = await addInvoice(leaseId, 1, { dueDate: '2026-12-20' });
    const older = await addInvoice(leaseId, 2, { dueDate: '2026-12-05' });
    await addCredit(leaseId, 1_400_000);

    const result = await apply();
    expect(result).toEqual({
      applied: [
        {
          invoiceId: older,
          number: invoiceNumber(2),
          paymentId: expect.any(String),
          amountPaise: 1_000_000,
        },
        {
          invoiceId: later,
          number: invoiceNumber(1),
          paymentId: expect.any(String),
          amountPaise: 400_000,
        },
      ],
      balancePaise: 0,
      ...NOT_SWEPT,
    });
    expect(await stateOf(older, later)).toEqual([
      ['PAID', 1_000_000],
      ['PARTIALLY_PAID', 400_000],
    ]);

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: result.applied[0]!.paymentId },
      include: { creditTransactions: true },
    });
    expect(payment).toMatchObject({
      method: 'CREDIT',
      status: 'SUCCEEDED',
      amountPaise: 1_000_000,
      appliedPaise: 1_000_000,
      receiptNumber: null,
      paidByTenantId: null,
      paidAt: expect.any(Date),
      creditTransactions: [{ type: 'APPLIED', amountPaise: -1_000_000, occurredOn: TODAY }],
    });
    await expectLedgerConsistent(leaseId);
  });

  it('breaks a tie on the due date by creation order', async () => {
    const first = await addInvoice(leaseId, 1);
    const second = await addInvoice(leaseId, 2);
    await addCredit(leaseId, 1_000_000);
    await apply();
    expect(await stateOf(first, second)).toEqual([
      ['PAID', 1_000_000],
      ['ISSUED', 0],
    ]);
  });

  it('pays `first` before older invoices, and ignores it when nothing is owed on it', async () => {
    const older = await addInvoice(leaseId, 1, { dueDate: '2026-11-05' });
    const own = await addInvoice(leaseId, 2, { dueDate: '2026-12-05' });
    await addCredit(leaseId, 1_200_000);
    await apply(own);
    expect(await stateOf(older, own)).toEqual([
      ['PARTIALLY_PAID', 200_000],
      ['PAID', 1_000_000],
    ]);

    await addCredit(leaseId, 100_000);
    await apply(own); // PAID now, so the credit goes on to the older one
    expect(await stateOf(older, own)).toEqual([
      ['PARTIALLY_PAID', 300_000],
      ['PAID', 1_000_000],
    ]);
    await expectLedgerConsistent(leaseId);
  });

  it('leaves room for pending Razorpay payments', async () => {
    const part = await addInvoice(leaseId, 1, { dueDate: '2026-12-01' });
    const full = await addInvoice(leaseId, 2, { dueDate: '2026-12-02' });
    const open = await addInvoice(leaseId, 3, { dueDate: '2026-12-03' });
    await addPendingPayment(part, 700_000); // ₹3,000 left to pay
    await addPendingPayment(full, 1_000_000); // nothing left to pay
    await addCredit(leaseId, 500_000);
    await apply();
    expect(await stateOf(part, full, open)).toEqual([
      ['PARTIALLY_PAID', 300_000],
      ['ISSUED', 0],
      ['PARTIALLY_PAID', 200_000],
    ]);
    await expectLedgerConsistent(leaseId);
  });

  it('pays a DEPOSIT invoice in its turn, and records it as collected', async () => {
    // ₹10,000 deposit; its ledger and HELD are checked by expectLedgerConsistent too.
    await prisma.lease.update({ where: { id: leaseId }, data: { depositPaise: 1_000_000 } });
    const rent = await addInvoice(leaseId, 1, { dueDate: '2026-12-06' });
    const deposit = await addInvoice(leaseId, 2, { type: 'DEPOSIT', dueDate: '2026-12-05' });
    await addCredit(leaseId, 700_000);
    const { applied } = await apply();
    expect(await stateOf(deposit, rent)).toEqual([
      ['PARTIALLY_PAID', 700_000],
      ['ISSUED', 0],
    ]);
    expect(
      await prisma.deposit.findUnique({ where: { leaseId }, include: { transactions: true } }),
    ).toMatchObject({
      status: 'PENDING', // not all of it yet
      balancePaise: 700_000,
      transactions: [
        {
          type: 'COLLECTION',
          amountPaise: 700_000,
          paymentId: applied[0]!.paymentId,
          occurredOn: TODAY,
        },
      ],
    });

    await addCredit(leaseId, 500_000); // the last ₹3,000 of the deposit, then the rent
    await apply();
    expect(await stateOf(deposit, rent)).toEqual([
      ['PAID', 1_000_000],
      ['PARTIALLY_PAID', 200_000],
    ]);
    expect(await prisma.deposit.findUnique({ where: { leaseId } })).toMatchObject({
      status: 'HELD',
      balancePaise: 1_000_000,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('never pays a VOID invoice, or another lease`s', async () => {
    const otherFlat = flatIds[1];
    const otherLease = await addLeaseWithRoster(otherFlat!, 'ACTIVE', []);
    const ids = [await addInvoice(leaseId, 2, { status: 'VOID' }), await addInvoice(otherLease, 3)];
    await addCredit(leaseId, 500_000);
    expect(await apply()).toEqual({ applied: [], balancePaise: 500_000, ...NOT_SWEPT });
    expect(await stateOf(...ids)).toEqual([
      ['VOID', 0],
      ['ISSUED', 0],
    ]);
    await expectLedgerConsistent(leaseId);
  });

  it('keeps what isn`t owed on the lease', async () => {
    const invoice = await addInvoice(leaseId, 1, { status: 'PARTIALLY_PAID', paidPaise: 600_000 });
    await addCredit(leaseId, 900_000);
    expect(await apply()).toMatchObject({
      applied: [{ amountPaise: 400_000 }],
      balancePaise: 500_000,
    });
    expect(await stateOf(invoice)).toEqual([['PAID', 1_000_000]]);
    await expectLedgerConsistent(leaseId);

    // Applying again spends nothing.
    expect(await apply()).toEqual({ applied: [], balancePaise: 500_000, ...NOT_SWEPT });
  });
});
