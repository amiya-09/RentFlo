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
    data: { invoiceId, method: 'CREDIT', status: 'SUCCEEDED', amountPaise: 100, appliedPaise: 100 },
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

  it('other types may name an invoice (not limited on purpose)', async () => {
    await insert({ type: 'OVERPAYMENT', amountPaise: 500, paymentId, invoiceId });
  });
});

describe('CreditTransaction_number_key', () => {
  it('refuses a second credit note with the same number', async () => {
    await creditNote();
    const err: unknown = await creditNote().catch((e: unknown) => e);
    expect(uniqueViolationIndex(err)).toBe('CreditTransaction_number_key');
  });
});
