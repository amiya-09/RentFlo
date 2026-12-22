import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// What the database itself refuses for refunds through Razorpay (piece 38a, ARCHITECTURE
// §2.5), checked with direct inserts so it holds even if a service check is ever missed.
// Payment_not_refunded is in payments.constraints.test.ts; REFUND_RETURN's sign is also in
// credit.constraints.test.ts's sign table.

type RefundRow = Prisma.RazorpayRefundUncheckedCreateInput;

const day = fromDateOnly('2026-12-22');
let leaseId: string;
let depositId: string;
let payeeTenantId: string;
let paymentId: string;

beforeEach(async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
  payeeTenantId = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  ({ id: depositId } = await prisma.deposit.create({ data: { leaseId } }));
  ({ id: paymentId } = await prisma.payment.create({
    data: {
      invoiceId: await addInvoice(leaseId, 1),
      method: 'RAZORPAY',
      status: 'SUCCEEDED',
      amountPaise: 500,
      appliedPaise: 500,
      paidOn: day,
      paidAt: new Date(),
      razorpayOrderId: `order_test_${randomUUID()}`,
      razorpayPaymentId: `pay_test_${randomUUID()}`,
      receiptNumber: 'RCPT-2026-000001',
      paidByTenantId: payeeTenantId,
    },
  }));
});

let lastNumber = 0;
const refundFields = () => ({
  type: 'REFUND' as const,
  amountPaise: -500,
  number: `RFD-2026-${String(++lastNumber).padStart(6, '0')}`,
  requestId: randomUUID(),
  payeeTenantId,
  refundMethod: 'RAZORPAY' as const,
  occurredOn: day,
});

function creditRefund(change: Partial<Prisma.CreditTransactionUncheckedCreateInput> = {}) {
  return prisma.creditTransaction.create({ data: { leaseId, ...refundFields(), ...change } });
}

function depositRefund(change: Partial<Prisma.DepositTransactionUncheckedCreateInput> = {}) {
  return prisma.depositTransaction.create({ data: { depositId, ...refundFields(), ...change } });
}

function razorpayRefund(row: Partial<RefundRow> = {}) {
  return prisma.razorpayRefund.create({
    data: { paymentId, razorpayPaymentId: 'pay_test_1', amountPaise: 500, ...row },
  });
}

const failed = {
  state: 'FAILED',
  failedAt: new Date(),
  failureReason: 'Not enough balance',
} as const;
const processed = { state: 'PROCESSED', processedAt: new Date() } as const;
const rfnd = () => ({ razorpayRefundId: `rfnd_test_${randomUUID()}` });

async function violatedIndex(write: Promise<unknown>): Promise<string | undefined> {
  return uniqueViolationIndex(
    await write.then(
      () => null,
      (err: unknown) => err,
    ),
  );
}

describe('RazorpayRefund_amount', () => {
  it('sends back more than nothing', async () => {
    for (const amountPaise of [0, -500]) {
      await expect(razorpayRefund({ amountPaise })).rejects.toThrow('RazorpayRefund_amount');
    }
    expect(await razorpayRefund()).toMatchObject({ state: 'REQUESTED', amountPaise: 500 });
  });
});

describe('RazorpayRefund_links', () => {
  it('comes out of the deposit, or credit, or (a capture problem) neither: never both', async () => {
    const both = {
      depositTransactionId: (await depositRefund()).id,
      creditTransactionId: (await creditRefund()).id,
    };
    await expect(razorpayRefund(both)).rejects.toThrow('RazorpayRefund_links');
    await razorpayRefund({ depositTransactionId: both.depositTransactionId });
    await razorpayRefund({ creditTransactionId: both.creditTransactionId });
  });

  it('only a failed deposit refund goes back as credit', async () => {
    const returned = await prisma.creditTransaction.create({
      data: { leaseId, type: 'REFUND_RETURN', amountPaise: 500, reason: 'x', occurredOn: day },
    });
    const returnCreditTransactionId = returned.id;
    const deposit = async () => ({ depositTransactionId: (await depositRefund()).id });
    const credit = { creditTransactionId: (await creditRefund()).id };
    for (const row of [
      { ...(await deposit()), ...rfnd(), ...processed }, // not failed
      { ...credit, ...failed }, // credit goes back as a REFUND_REVERSAL, not a return
      { ...failed }, // a capture problem has nothing to return
    ]) {
      await expect(razorpayRefund({ ...row, returnCreditTransactionId })).rejects.toThrow(
        'RazorpayRefund_links',
      );
    }
    await razorpayRefund({ ...(await deposit()), ...failed, returnCreditTransactionId });
  });

  it('one RazorpayRefund per ledger row, and per return', async () => {
    const { id: creditTransactionId } = await creditRefund();
    await razorpayRefund({ creditTransactionId });
    expect(await violatedIndex(razorpayRefund({ creditTransactionId }))).toBe(
      'RazorpayRefund_creditTransactionId_key',
    );
    const { id: depositTransactionId } = await depositRefund();
    await razorpayRefund({ depositTransactionId });
    expect(await violatedIndex(razorpayRefund({ depositTransactionId }))).toBe(
      'RazorpayRefund_depositTransactionId_key',
    );
  });
});

describe('RazorpayRefund_state', () => {
  const refused = 'RazorpayRefund_state';

  it('FAILED has the moment and Razorpay`s words; nothing else has either', async () => {
    await expect(razorpayRefund({ ...failed, failedAt: null })).rejects.toThrow(refused);
    await expect(razorpayRefund({ ...failed, failureReason: null })).rejects.toThrow(refused);
    await expect(razorpayRefund({ failedAt: new Date() })).rejects.toThrow(refused);
    await expect(
      razorpayRefund({ ...rfnd(), state: 'PENDING', failureReason: 'x' }),
    ).rejects.toThrow(refused);
    await razorpayRefund(failed); // refused at once: no rfnd_… id
  });

  it('PROCESSED has its moment, and keeps it if it fails afterwards; unfinished ones have none', async () => {
    await expect(razorpayRefund({ ...rfnd(), ...processed, processedAt: null })).rejects.toThrow(
      refused,
    );
    for (const state of ['REQUESTED', 'PENDING'] as const) {
      await expect(
        razorpayRefund({ ...rfnd(), state, processedAt: new Date() }),
        state,
      ).rejects.toThrow(refused);
    }
    await razorpayRefund({ ...rfnd(), ...processed });
    await razorpayRefund({ ...rfnd(), ...failed, processedAt: new Date() }); // Razorpay's "reversed"
  });

  it('PENDING and PROCESSED have Razorpay`s rfnd_… id; REQUESTED needn`t', async () => {
    await expect(razorpayRefund({ state: 'PENDING' })).rejects.toThrow(refused);
    await expect(razorpayRefund(processed)).rejects.toThrow(refused);
    await razorpayRefund({ state: 'PENDING', ...rfnd() });
    // A credit refund: a second capture-problem one would break the index below.
    await razorpayRefund({ state: 'REQUESTED', creditTransactionId: (await creditRefund()).id });
  });

  it('an rfnd_… id belongs to one row', async () => {
    const id = rfnd();
    await razorpayRefund({ state: 'PENDING', ...id });
    expect(await violatedIndex(razorpayRefund({ state: 'PENDING', ...id }))).toBe(
      'RazorpayRefund_razorpayRefundId_key',
    );
  });
});

describe('RazorpayRefund_one_capture_refund', () => {
  const index = 'RazorpayRefund_one_capture_refund';

  it('one unfinished or processed capture-problem refund per payment', async () => {
    const first = await razorpayRefund();
    expect(await violatedIndex(razorpayRefund())).toBe(index);
    await prisma.razorpayRefund.update({
      where: { id: first.id },
      data: { ...rfnd(), ...processed },
    });
    expect(await violatedIndex(razorpayRefund())).toBe(index); // the money has gone back
  });

  it('after one failed, the Owner may try again', async () => {
    await razorpayRefund(failed);
    await razorpayRefund(failed);
    await razorpayRefund();
    expect(await violatedIndex(razorpayRefund())).toBe(index);
  });

  it('refunds of credit or deposit through one payment: as many as its amount allows', async () => {
    await razorpayRefund(); // and a capture-problem one: the index ignores the ledger refunds
    for (let n = 0; n < 2; n++) {
      await razorpayRefund({ creditTransactionId: (await creditRefund()).id });
      await razorpayRefund({ depositTransactionId: (await depositRefund()).id });
    }
    expect(await prisma.razorpayRefund.count({ where: { paymentId } })).toBe(5);
  });
});

describe('the ledgers', () => {
  it('a refund through Razorpay keeps its rfnd_… id on RazorpayRefund, not as a reference', async () => {
    const reference = 'rfnd_FP8QHiV938haTz';
    await expect(creditRefund({ reference })).rejects.toThrow('CreditTransaction_razorpay_refund');
    await expect(depositRefund({ reference })).rejects.toThrow(
      'DepositTransaction_razorpay_refund',
    );
    await creditRefund();
    await depositRefund();
    // A refund paid by hand keeps its UTR.
    await creditRefund({ refundMethod: 'BANK_TRANSFER', reference: 'UTR-1' });
    await depositRefund({ refundMethod: 'UPI', reference: 'UTR-2' });
  });

  it('REFUND_RETURN adds credit, and says why', async () => {
    const row = { leaseId, type: 'REFUND_RETURN', occurredOn: day } as const;
    const reason = "Razorpay couldn't send it: the bank account is closed";
    await expect(
      prisma.creditTransaction.create({ data: { ...row, amountPaise: -500, reason } }),
    ).rejects.toThrow('CreditTransaction_sign');
    await expect(
      prisma.creditTransaction.create({ data: { ...row, amountPaise: 500 } }),
    ).rejects.toThrow('CreditTransaction_links');
    await prisma.creditTransaction.create({ data: { ...row, amountPaise: 500, reason } });
  });

  it('an expense is never paid through Razorpay', async () => {
    const expense = (paymentMethod: 'RAZORPAY' | 'UPI') =>
      prisma.expense.create({
        data: {
          category: 'REPAIRS',
          amountPaise: 500,
          incurredOn: day,
          description: 'Tap washer',
          paymentMethod,
        },
      });
    await expect(expense('RAZORPAY')).rejects.toThrow('Expense_not_razorpay');
    await expense('UPI');
  });
});
