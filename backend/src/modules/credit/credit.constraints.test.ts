import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// What the database itself refuses on the credit ledger (ARCHITECTURE §2.5), checked with
// direct inserts so it holds even if a service check is ever missed.

type CreditRow = Prisma.CreditTransactionUncheckedCreateInput;

let leaseId: string;
let invoiceId: string;
let paymentId: string;

beforeEach(async () => {
  const [flatId] = await flatsOnOneFloor(await ownerToken(), 1);
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
  invoiceId = await addInvoice(leaseId, 1);
  const payment = await prisma.payment.create({
    data: {
      invoiceId,
      method: 'CREDIT',
      status: 'SUCCEEDED',
      amountPaise: 100,
      appliedPaise: 100,
      paidOn: fromDateOnly('2026-12-17'),
    },
  });
  paymentId = payment.id;
});

function insert(row: Pick<CreditRow, 'type' | 'amountPaise'> & Partial<CreditRow>) {
  return prisma.creditTransaction.create({
    data: { leaseId, occurredOn: fromDateOnly('2026-12-17'), ...row },
  });
}

function creditNote(overrides: Partial<CreditRow> = {}) {
  return insert({
    type: 'CREDIT_NOTE',
    amountPaise: 500,
    number: 'CN-2026-000001',
    invoiceId,
    reason: 'Billed twice',
    ...overrides,
  });
}

describe('CreditTransaction_links', () => {
  it('a credit note needs its number, its invoice and its reason', async () => {
    await expect(creditNote({ number: null })).rejects.toThrow('CreditTransaction_links');
    await expect(creditNote({ invoiceId: null })).rejects.toThrow('CreditTransaction_links');
    await expect(creditNote({ reason: null })).rejects.toThrow('CreditTransaction_links');
    await creditNote();
    expect(await prisma.creditTransaction.count()).toBe(1);
  });

  it('only a credit note has a number', async () => {
    const overpayment = { type: 'OVERPAYMENT', amountPaise: 500, paymentId } as const;
    await expect(insert({ ...overpayment, number: 'CN-2026-000001' })).rejects.toThrow(
      'CreditTransaction_links',
    );
    await insert(overpayment);
  });

  it('an application names the payment it made', async () => {
    const applied = { type: 'APPLIED', amountPaise: -100 } as const;
    await expect(insert(applied)).rejects.toThrow('CreditTransaction_links');
    await insert({ ...applied, paymentId });
  });

  it('every row a payment made names that payment', async () => {
    const reason = 'Typo';
    await expect(insert({ type: 'OVERPAYMENT', amountPaise: 500 })).rejects.toThrow(
      'CreditTransaction_links',
    );
    await expect(insert({ type: 'REVERSAL', amountPaise: -500, reason })).rejects.toThrow(
      'CreditTransaction_links',
    );
    await expect(insert({ type: 'APPLIED_REVERSAL', amountPaise: 100, reason })).rejects.toThrow(
      'CreditTransaction_links',
    );
    // Credit carried over on a renewal comes from no payment.
    await insert({ type: 'TRANSFER_IN', amountPaise: 500 });
  });

  it('both reversals need a reason', async () => {
    const overpaid = { type: 'REVERSAL', amountPaise: -500, paymentId } as const;
    const givenBack = { type: 'APPLIED_REVERSAL', amountPaise: 100, paymentId } as const;
    await expect(insert(overpaid)).rejects.toThrow('CreditTransaction_links');
    await expect(insert(givenBack)).rejects.toThrow('CreditTransaction_links');
    await insert({ ...overpaid, reason: 'Typo' });
    await insert({ ...givenBack, reason: 'Typo' });
  });

  it('other types may name an invoice (not limited on purpose)', async () => {
    await insert({ type: 'OVERPAYMENT', amountPaise: 500, paymentId, invoiceId });
  });
});

// The type alone decides the sign. That's why giving credit back is APPLIED_REVERSAL and not
// a positive REVERSAL: the database can still refuse a reversal written the wrong way round.
describe('CreditTransaction_sign', () => {
  it('REVERSAL only takes credit away, APPLIED_REVERSAL only gives it back', async () => {
    const row = { paymentId, reason: 'Typo' };
    await expect(insert({ ...row, type: 'REVERSAL', amountPaise: 100 })).rejects.toThrow(
      'CreditTransaction_sign',
    );
    await expect(insert({ ...row, type: 'APPLIED_REVERSAL', amountPaise: -100 })).rejects.toThrow(
      'CreditTransaction_sign',
    );
  });
});

describe('CreditTransaction_paymentId_type_key', () => {
  it('a CREDIT payment is applied once and given back once', async () => {
    await insert({ type: 'APPLIED', amountPaise: -100, paymentId });
    const back = { type: 'APPLIED_REVERSAL', amountPaise: 100, paymentId, reason: 'Typo' } as const;
    await insert(back);
    const again: unknown = await insert(back).catch((e: unknown) => e);
    expect(uniqueViolationIndex(again)).toBe('CreditTransaction_paymentId_type_key');
  });
});

describe('CreditTransaction_number_key', () => {
  it('refuses a second credit note with the same number', async () => {
    await creditNote();
    const err: unknown = await creditNote().catch((e: unknown) => e);
    expect(uniqueViolationIndex(err)).toBe('CreditTransaction_number_key');
  });
});
