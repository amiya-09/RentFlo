import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { addDays, fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// What the database itself refuses around a move-out (piece 26a, ARCHITECTURE §2.5), checked
// with direct writes so it holds even if a service check is ever missed.

const lastDay = fromDateOnly('2026-12-10');
let leaseId: string;

beforeEach(async () => {
  const [flatId] = await flatsOnOneFloor(await ownerToken(), 1);
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
});

const changeLease = (data: Prisma.LeaseUpdateInput) =>
  prisma.lease.update({ where: { id: leaseId }, data });

const ended = { status: 'ENDED', endedAt: new Date(), endReason: 'MOVED_OUT' } as const;

describe('Lease_move_out', () => {
  it('a lease under notice or over has a last day', async () => {
    await expect(changeLease({ status: 'NOTICE' })).rejects.toThrow('Lease_move_out');
    await expect(changeLease(ended)).rejects.toThrow('Lease_move_out');
    await changeLease({ status: 'NOTICE', moveOutDate: lastDay });
    await changeLease(ended);
  });

  it('no other lease has one', async () => {
    await expect(changeLease({ moveOutDate: lastDay })).rejects.toThrow('Lease_move_out');
    for (const status of ['DRAFT', 'CANCELLED'] as const) {
      await expect(changeLease({ status, moveOutDate: lastDay })).rejects.toThrow('Lease_move_out');
      await changeLease({ status });
    }
  });
});

describe('Lease_ended', () => {
  it('an ended lease says when it was recorded and why', async () => {
    const over = { ...ended, moveOutDate: lastDay };
    await expect(changeLease({ ...over, endedAt: null })).rejects.toThrow('Lease_ended');
    await expect(changeLease({ ...over, endReason: null })).rejects.toThrow('Lease_ended');
    await changeLease(over);
  });

  it('a lease that is not over says neither', async () => {
    await expect(changeLease({ endedAt: new Date() })).rejects.toThrow('Lease_ended');
    await expect(changeLease({ endReason: 'RENEWED' })).rejects.toThrow('Lease_ended');
  });
});

describe('Invoice_closed', () => {
  const changeInvoice = (id: string, data: Prisma.InvoiceUpdateInput) =>
    prisma.invoice.update({ where: { id }, data });

  it('is CLOSED exactly when closedAt is set', async () => {
    const id = await addInvoice(leaseId, 1, { type: 'DEPOSIT' });
    await expect(changeInvoice(id, { status: 'CLOSED' })).rejects.toThrow('Invoice_closed');
    await expect(changeInvoice(id, { closedAt: new Date() })).rejects.toThrow('Invoice_closed');
    await changeInvoice(id, { status: 'CLOSED', closedAt: new Date() });
  });

  it('may have part of the money on it, unlike VOID', async () => {
    const id = await addInvoice(leaseId, 1, { type: 'DEPOSIT', status: 'PARTIALLY_PAID' });
    await changeInvoice(id, { status: 'CLOSED', closedAt: new Date() });
  });

  it('only a deposit invoice: rent and charges stay owed', async () => {
    for (const [n, type] of (['RENT', 'CHARGE'] as const).entries()) {
      const id = await addInvoice(leaseId, n + 1, { type });
      await expect(changeInvoice(id, { status: 'CLOSED', closedAt: new Date() })).rejects.toThrow(
        'Invoice_closed',
      );
    }
  });
});

describe('Deposit_settled', () => {
  it('is SETTLED exactly when settledAt is set', async () => {
    const { id } = await prisma.deposit.create({ data: { leaseId } });
    const change = (data: Prisma.DepositUpdateInput) =>
      prisma.deposit.update({ where: { id }, data });
    await expect(change({ status: 'SETTLED' })).rejects.toThrow('Deposit_settled');
    await expect(change({ settledAt: new Date() })).rejects.toThrow('Deposit_settled');
    await change({ status: 'SETTLED', settledAt: new Date() });
  });

  it('is never SETTLED with money left in it', async () => {
    const { id } = await prisma.deposit.create({
      data: { leaseId, status: 'IN_SETTLEMENT', balancePaise: 1 },
    });
    const settled = { status: 'SETTLED', settledAt: new Date() } as const;
    await expect(prisma.deposit.update({ where: { id }, data: settled })).rejects.toThrow(
      'Deposit_settled',
    );
    await prisma.deposit.update({ where: { id }, data: { ...settled, balancePaise: 0 } });
  });
});

// Backing out before the start (piece 28a, §6 item 21). Dates count from the lease's own start.
describe('Lease_dates and Lease_backed_out', () => {
  const backedOut = { status: 'ENDED', endedAt: new Date(), endReason: 'BACKED_OUT' } as const;
  const startPlus = async (days: number) => {
    const { startDate } = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    return addDays(startDate, days);
  };

  it('only a lease the tenants backed out of ends before it started', async () => {
    const dayBefore = await startPlus(-1);
    await expect(changeLease({ ...ended, moveOutDate: dayBefore })).rejects.toThrow('Lease_dates');
    await expect(changeLease({ status: 'NOTICE', moveOutDate: dayBefore })).rejects.toThrow(
      'Lease_dates',
    );
    await changeLease({ ...backedOut, moveOutDate: dayBefore });
  });

  it('backed out means exactly the day before the start', async () => {
    for (const days of [-2, 0, 14]) {
      await expect(
        changeLease({ ...backedOut, moveOutDate: await startPlus(days) }),
        `start ${days}`,
      ).rejects.toThrow('Lease_backed_out');
    }
  });
});
