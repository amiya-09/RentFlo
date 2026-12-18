import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';
import { DEPOSIT_SIGN } from './deposits.rules.js';

// What the database itself refuses in a deposit's settlement (piece 27a, ARCHITECTURE §2.5),
// checked with direct inserts so it holds even if a service check is ever missed. COLLECTION
// and its REVERSAL are in payments.constraints.test.ts, the credit ledger's refunds in
// credit.constraints.test.ts.

type DepositRow = Prisma.DepositTransactionUncheckedCreateInput;

const day = fromDateOnly('2026-12-17');
const reason = 'Typo';
let depositId: string;
let paymentId: string;
let payeeTenantId: string;

beforeEach(async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
  payeeTenantId = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  ({ id: depositId } = await prisma.deposit.create({ data: { leaseId } }));
  ({ id: paymentId } = await prisma.payment.create({
    data: {
      invoiceId: await addInvoice(leaseId, 1),
      method: 'DEPOSIT_ADJUSTMENT',
      status: 'SUCCEEDED',
      amountPaise: 500,
      appliedPaise: 500,
      paidOn: day,
    },
  }));
});

function insert(row: Pick<DepositRow, 'type' | 'amountPaise'> & Partial<DepositRow>) {
  return prisma.depositTransaction.create({ data: { depositId, occurredOn: day, ...row } });
}

function refund(overrides: Partial<DepositRow> = {}) {
  return insert({
    type: 'REFUND',
    amountPaise: -500,
    number: 'RFD-2026-000001',
    requestId: randomUUID(),
    payeeTenantId,
    refundMethod: 'UPI',
    ...overrides,
  });
}

describe('DepositTransaction_links: deductions', () => {
  it('a deduction names the payment it made', async () => {
    const deduction = { type: 'DEDUCTION', amountPaise: -500 } as const;
    await expect(insert(deduction)).rejects.toThrow('DepositTransaction_links');
    await insert({ ...deduction, paymentId });
  });

  it('an undone deduction and returned credit name the payment and say why', async () => {
    const undone = { type: 'DEDUCTION_REVERSAL', amountPaise: 500 } as const;
    const returned = { type: 'CREDIT_RETURN', amountPaise: -500 } as const;
    for (const row of [undone, returned]) {
      await expect(insert({ ...row, reason })).rejects.toThrow('DepositTransaction_links');
      await expect(insert({ ...row, paymentId })).rejects.toThrow('DepositTransaction_links');
      await insert({ ...row, paymentId, reason });
    }
  });

  it('a deduction is undone once', async () => {
    const undone = { type: 'DEDUCTION_REVERSAL', amountPaise: 500, paymentId, reason } as const;
    await insert(undone);
    const again: unknown = await insert(undone).catch((e: unknown) => e);
    expect(uniqueViolationIndex(again)).toBe('DepositTransaction_paymentId_type_key');
  });

  it('RENT_ADJUSTMENT is retired', async () => {
    await expect(
      insert({ type: 'RENT_ADJUSTMENT', amountPaise: -500, paymentId, reason }),
    ).rejects.toThrow('DepositTransaction_links');
  });
});

describe('DepositTransaction_links: refunds', () => {
  it('a refund has a number, a request id, a recipient and a method', async () => {
    for (const missing of ['number', 'requestId', 'payeeTenantId', 'refundMethod'] as const) {
      await expect(refund({ [missing]: null }), missing).rejects.toThrow(
        'DepositTransaction_links',
      );
    }
    await refund();
  });

  it('no other row has any of them', async () => {
    const deduction = { type: 'DEDUCTION', amountPaise: -500, paymentId } as const;
    const refundOnly: Partial<DepositRow>[] = [
      { number: 'RFD-2026-000001' },
      { requestId: randomUUID() },
      { payeeTenantId },
      { refundMethod: 'CASH' },
    ];
    for (const extra of refundOnly) {
      await expect(insert({ ...deduction, ...extra }), JSON.stringify(extra)).rejects.toThrow(
        'DepositTransaction_links',
      );
    }
  });

  it('a reversed refund names the refund and says why; nothing else names one', async () => {
    const { id: reversesId } = await refund();
    const undone = { type: 'REFUND_REVERSAL', amountPaise: 500 } as const;
    await expect(insert({ ...undone, reason })).rejects.toThrow('DepositTransaction_links');
    await expect(insert({ ...undone, reversesId })).rejects.toThrow('DepositTransaction_links');
    await expect(
      insert({ type: 'DEDUCTION', amountPaise: -500, paymentId, reversesId }),
    ).rejects.toThrow('DepositTransaction_links');
    await insert({ ...undone, reversesId, reason });
  });
});

describe('unique indexes on refunds', () => {
  it('one refund per number and per request', async () => {
    const requestId = randomUUID();
    await refund({ requestId });
    const sameNumber: unknown = await refund().catch((e: unknown) => e);
    expect(uniqueViolationIndex(sameNumber)).toBe('DepositTransaction_number_key');
    const sameRequest: unknown = await refund({ number: 'RFD-2026-000002', requestId }).catch(
      (e: unknown) => e,
    );
    expect(uniqueViolationIndex(sameRequest)).toBe('DepositTransaction_requestId_key');
  });

  it('a refund is reversed once', async () => {
    const { id: reversesId } = await refund();
    const undone = { type: 'REFUND_REVERSAL', amountPaise: 500, reversesId, reason } as const;
    await insert(undone);
    const again: unknown = await insert(undone).catch((e: unknown) => e);
    expect(uniqueViolationIndex(again)).toBe('DepositTransaction_reversesId_key');
  });
});

describe('DepositTransaction_sign', () => {
  it('the new types move money one way only', async () => {
    const { id: reversesId } = await refund();
    const row = { paymentId, reason };
    const wrongWay = [
      { ...row, type: 'DEDUCTION', amountPaise: 500 },
      { ...row, type: 'DEDUCTION_REVERSAL', amountPaise: -500 },
      { ...row, type: 'CREDIT_RETURN', amountPaise: 500 },
      { reason, reversesId, type: 'REFUND_REVERSAL', amountPaise: -500 },
    ] as const;
    for (const entry of wrongWay) {
      await expect(insert(entry), entry.type).rejects.toThrow('DepositTransaction_sign');
    }
    await expect(refund({ amountPaise: 500, number: 'RFD-2026-000002' })).rejects.toThrow(
      'DepositTransaction_sign',
    );
  });
});

// DEPOSIT_SIGN (piece 27c) decides the sign every writer stores. It must say what the
// database's sign CHECK says, for every ledger type. The CHECK's own text is read from the
// catalog and evaluated over every (type, ±1) pair, so a migration that changes it, or a new
// type added to one side only, fails here.
describe('DepositTransaction_sign and DEPOSIT_SIGN agree', () => {
  it('each type is allowed exactly the sign the table gives it', async () => {
    const [constraint] = await prisma.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'DepositTransaction_sign'`;
    const condition = constraint!.definition.replace(/^CHECK /, '');
    // The condition comes from the database itself, not from a request, so building the
    // query from it is safe here.
    const allowed = await prisma.$queryRawUnsafe<{ type: string; sign: number }[]>(`
      SELECT type::text AS type, "amountPaise" AS sign FROM (
        SELECT t AS type, s AS "amountPaise"
        FROM unnest(enum_range(NULL::"DepositTransactionType")) AS t
        CROSS JOIN (VALUES (1), (-1)) AS v(s)
      ) AS probe
      WHERE ${condition}
      ORDER BY 1`);
    const expected = Object.entries(DEPOSIT_SIGN)
      .map(([type, sign]) => ({ type, sign }))
      .sort((a, b) => a.type.localeCompare(b.type));
    expect(allowed).toEqual(expected);
  });
});
