import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { allowedSigns, signRows } from '../../test/constraintHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';
import { CREDIT_SIGN } from './credit.transfer.js';

// What the database itself refuses on the credit ledger (ARCHITECTURE §2.5), checked with
// direct inserts so it holds even if a service check is ever missed.

type CreditRow = Prisma.CreditTransactionUncheckedCreateInput;

let leaseId: string;
let invoiceId: string;
let paymentId: string;
let payeeTenantId: string;

beforeEach(async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
  payeeTenantId = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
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

function refund(overrides: Partial<CreditRow> = {}) {
  return insert({
    type: 'REFUND',
    amountPaise: -500,
    number: 'RFD-2026-000001',
    requestId: randomUUID(),
    payeeTenantId,
    refundMethod: 'CASH',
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

  it('only a credit note or a refund has a number', async () => {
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

// Refunds of leftover credit and the way back for swept credit (piece 27a): the same rules as
// the deposit ledger's, in deposits.constraints.test.ts.
describe('CreditTransaction_links: refunds and returned credit', () => {
  it('a refund has a number, a request id, a recipient and a method', async () => {
    for (const missing of ['number', 'requestId', 'payeeTenantId', 'refundMethod'] as const) {
      await expect(refund({ [missing]: null }), missing).rejects.toThrow('CreditTransaction_links');
    }
    await refund();
  });

  it('no other row has a recipient or a method', async () => {
    const refundOnly: Partial<CreditRow>[] = [{ payeeTenantId }, { refundMethod: 'CASH' }];
    for (const extra of refundOnly) {
      await expect(creditNote(extra), JSON.stringify(extra)).rejects.toThrow(
        'CreditTransaction_links',
      );
    }
  });

  // Group H: a credit note may have one (the Owner's form sends it) and may not (move-out).
  it('besides a refund, only a credit note may have a request id, and never the same one', async () => {
    const requestId = randomUUID();
    await creditNote({ requestId });
    const again: unknown = await creditNote({ requestId, number: 'CN-2026-000002' }).catch(
      (e: unknown) => e,
    );
    expect(uniqueViolationIndex(again)).toBe('CreditTransaction_requestId_key');
    await expect(
      insert({ type: 'TRANSFER_IN', amountPaise: 500, requestId: randomUUID() }),
    ).rejects.toThrow('CreditTransaction_links');
  });

  it('a reversed refund names the refund, once, and says why; nothing else names one', async () => {
    const { id: reversesId } = await refund();
    const undone = { type: 'REFUND_REVERSAL', amountPaise: 500 } as const;
    const reason = 'Typo';
    await expect(insert({ ...undone, reason })).rejects.toThrow('CreditTransaction_links');
    await expect(insert({ ...undone, reversesId })).rejects.toThrow('CreditTransaction_links');
    await expect(creditNote({ reversesId })).rejects.toThrow('CreditTransaction_links');
    await insert({ ...undone, reversesId, reason });
    const again: unknown = await insert({ ...undone, reversesId, reason }).catch((e: unknown) => e);
    expect(uniqueViolationIndex(again)).toBe('CreditTransaction_reversesId_key');
  });

  it('credit returned from a settlement names the payment and says why', async () => {
    const returned = { type: 'SETTLEMENT_RETURN', amountPaise: 500 } as const;
    await expect(insert({ ...returned, reason: 'Typo' })).rejects.toThrow(
      'CreditTransaction_links',
    );
    await expect(insert({ ...returned, paymentId })).rejects.toThrow('CreditTransaction_links');
    await insert({ ...returned, paymentId, reason: 'Typo' });
  });

  it('one refund per request', async () => {
    const requestId = randomUUID();
    await refund({ requestId });
    const err: unknown = await refund({ number: 'RFD-2026-000002', requestId }).catch(
      (e: unknown) => e,
    );
    expect(uniqueViolationIndex(err)).toBe('CreditTransaction_requestId_key');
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

describe('CreditTransaction_sign: refunds and returned credit', () => {
  it('a refund takes credit away; undoing one, or a sweep, only gives it back', async () => {
    const { id: reversesId } = await refund();
    const reason = 'Typo';
    const wrongWay = [
      { type: 'REFUND_REVERSAL', amountPaise: -500, reversesId, reason },
      { type: 'SETTLEMENT_RETURN', amountPaise: -500, paymentId, reason },
    ] as const;
    for (const row of wrongWay) {
      await expect(insert(row), row.type).rejects.toThrow('CreditTransaction_sign');
    }
    await expect(refund({ amountPaise: 500, number: 'RFD-2026-000002' })).rejects.toThrow(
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

// Every credit type's sign, as the database allows it (piece 28a), against CREDIT_SIGN, the
// table the credit transfer writers sign their rows from (piece 28b).
describe('CreditTransaction_sign allows exactly these signs', () => {
  it('each type, transfers included, has one sign', async () => {
    expect(await allowedSigns('CreditTransaction_sign', 'CreditTransactionType')).toEqual(
      signRows(CREDIT_SIGN),
    );
  });
});

// The other half of a deposit RELEASE (piece 28a).
describe('CreditTransaction: deposit releases', () => {
  it('a release gives credit, and says why', async () => {
    const reason = 'Deposit lowered to ₹50,000';
    await expect(insert({ type: 'DEPOSIT_RELEASE', amountPaise: -500, reason })).rejects.toThrow(
      'CreditTransaction_sign',
    );
    await expect(insert({ type: 'DEPOSIT_RELEASE', amountPaise: 500 })).rejects.toThrow(
      'CreditTransaction_links',
    );
    await insert({ type: 'DEPOSIT_RELEASE', amountPaise: 500, reason });
  });
});
