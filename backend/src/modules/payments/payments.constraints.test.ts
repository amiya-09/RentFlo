import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// What the database itself refuses on payments, voids and the deposit ledger (piece 25a,
// ARCHITECTURE §2.5), checked with direct writes so it holds even if a service check is
// ever missed. The credit ledger's rules are in credit.constraints.test.ts.

type PaymentRow = Prisma.PaymentUncheckedCreateInput;
type DepositRow = Prisma.DepositTransactionUncheckedCreateInput;

const day = fromDateOnly('2026-12-17');
let leaseId: string;
let invoiceId: string;

beforeEach(async () => {
  const [flatId] = await flatsOnOneFloor(await ownerToken(), 1);
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
  invoiceId = await addInvoice(leaseId, 1);
});

function pay(row: Partial<PaymentRow> = {}) {
  return prisma.payment.create({
    data: {
      invoiceId,
      method: 'CASH',
      status: 'SUCCEEDED',
      amountPaise: 500,
      appliedPaise: 500,
      paidOn: day,
      ...row,
    },
  });
}

describe('Payment_dates', () => {
  it('a payment that succeeded has the day it arrived; one that hasn`t needn`t', async () => {
    const reversal = { reversedAt: new Date(), reversalReason: 'Wrong amount' };
    await expect(pay({ paidOn: null })).rejects.toThrow('Payment_dates');
    await expect(pay({ status: 'REFUNDED', paidOn: null })).rejects.toThrow('Payment_dates');
    await expect(pay({ status: 'REVERSED', paidOn: null, ...reversal })).rejects.toThrow(
      'Payment_dates',
    );
    await pay({ status: 'PENDING', paidOn: null });
    await pay({ status: 'FAILED', paidOn: null });
    // paidAt, the exact moment, stays optional: the Owner only knows the day.
    expect(await pay()).toMatchObject({ paidOn: day, paidAt: null });
  });

  it('a reversed payment says when and why', async () => {
    const reversed = {
      status: 'REVERSED',
      reversedAt: new Date(),
      reversalReason: 'Typo',
    } as const;
    await expect(pay({ ...reversed, reversedAt: null })).rejects.toThrow('Payment_dates');
    await expect(pay({ ...reversed, reversalReason: null })).rejects.toThrow('Payment_dates');
    await pay(reversed);
  });
});

describe('Payment_requestId_key', () => {
  it('refuses a second payment with the same request id; any number may have none', async () => {
    const requestId = randomUUID();
    await pay({ requestId });
    const err: unknown = await pay({ requestId }).catch((e: unknown) => e);
    expect(uniqueViolationIndex(err)).toBe('Payment_requestId_key');
    await pay();
    await pay();
  });
});

describe('Invoice_void', () => {
  const change = (data: Prisma.InvoiceUpdateInput) =>
    prisma.invoice.update({ where: { id: invoiceId }, data });

  it('is VOID exactly when voidedAt is set', async () => {
    await expect(change({ status: 'VOID' })).rejects.toThrow('Invoice_void');
    await expect(change({ voidedAt: new Date() })).rejects.toThrow('Invoice_void');
    await change({ status: 'VOID', voidedAt: new Date() });
  });

  it('never has money on a VOID invoice', async () => {
    await expect(change({ status: 'VOID', voidedAt: new Date(), paidPaise: 1 })).rejects.toThrow(
      'Invoice_void',
    );
  });
});

describe('DepositTransaction_links', () => {
  it('a collection and its reversal name the payment, the reversal its reason; once each', async () => {
    const deposit = await prisma.deposit.create({ data: { leaseId } });
    const { id: paymentId } = await pay();
    const insert = (row: Pick<DepositRow, 'type' | 'amountPaise'> & Partial<DepositRow>) =>
      prisma.depositTransaction.create({
        data: { depositId: deposit.id, occurredOn: day, ...row },
      });
    const collection = { type: 'COLLECTION', amountPaise: 500 } as const;
    const reversal = { type: 'REVERSAL', amountPaise: -500 } as const;

    await expect(insert(collection)).rejects.toThrow('DepositTransaction_links');
    await expect(insert({ ...reversal, reason: 'Typo' })).rejects.toThrow(
      'DepositTransaction_links',
    );
    await expect(insert({ ...reversal, paymentId })).rejects.toThrow('DepositTransaction_links');

    await insert({ ...collection, paymentId });
    await insert({ ...reversal, paymentId, reason: 'Typo' });
    const again: unknown = await insert({ ...reversal, paymentId, reason: 'Typo' }).catch(
      (e: unknown) => e,
    );
    expect(uniqueViolationIndex(again)).toBe('DepositTransaction_paymentId_type_key');
  });
});
