import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// What the database itself refuses on payments, voids and the deposit ledger (pieces 25a and
// 30a, ARCHITECTURE §2.5), checked with direct writes so it holds even if a service check is
// ever missed. The credit ledger's rules are in credit.constraints.test.ts.

type PaymentRow = Prisma.PaymentUncheckedCreateInput;
type DepositRow = Prisma.DepositTransactionUncheckedCreateInput;

const day = fromDateOnly('2026-12-17');
let leaseId: string;
let invoiceId: string;
let payerId: string;

beforeEach(async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  payerId = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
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

// An online payment as checkout will create it: PENDING, with its order and its payer.
function online(row: Partial<PaymentRow> = {}) {
  return pay({
    method: 'RAZORPAY',
    status: 'PENDING',
    appliedPaise: 0,
    paidOn: null,
    razorpayOrderId: `order_test_${randomUUID()}`,
    paidByTenantId: payerId,
    ...row,
  });
}

// What a capture adds to an online payment. A function, because the ids are unique.
function capture() {
  return {
    status: 'SUCCEEDED',
    appliedPaise: 500,
    paidOn: day,
    paidAt: new Date(),
    razorpayPaymentId: `pay_test_${randomUUID()}`,
    receiptNumber: `RCPT-${randomUUID()}`,
  } as const;
}

describe('Payment_dates', () => {
  it('a payment that succeeded has the day it arrived; one that hasn`t needn`t', async () => {
    const reversal = { reversedAt: new Date(), reversalReason: 'Wrong amount' };
    await expect(pay({ paidOn: null })).rejects.toThrow('Payment_dates');
    await expect(pay({ status: 'REVERSED', paidOn: null, ...reversal })).rejects.toThrow(
      'Payment_dates',
    );
    await online({ status: 'PENDING', paidOn: null });
    await online({ status: 'FAILED', paidOn: null });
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

describe('Payment_order', () => {
  it('an online payment has its order id, and no other method has one', async () => {
    await expect(online({ razorpayOrderId: null })).rejects.toThrow('Payment_order');
    await expect(pay({ razorpayOrderId: 'order_test_1' })).rejects.toThrow('Payment_order');
    await online({ razorpayOrderId: 'order_test_1' });
    await pay({ razorpayOrderId: null });
  });

  it('an online payment has a payer; other methods may have none', async () => {
    await expect(online({ paidByTenantId: null })).rejects.toThrow('Payment_order');
    await online({ paidByTenantId: payerId });
    await pay({ paidByTenantId: null });
  });
});

describe('Payment_unfinished', () => {
  const unfinished = ['PENDING', 'FAILED'] as const;

  it.each(unfinished)('only an online payment can be %s', async (status) => {
    await expect(pay({ status, appliedPaise: 0, paidOn: null })).rejects.toThrow(
      'Payment_unfinished',
    );
    await online({ status });
  });

  it.each(unfinished)('a %s payment has paid nothing and has no receipt', async (status) => {
    const finishedFields: Partial<PaymentRow>[] = [
      { appliedPaise: 1 },
      { receiptNumber: 'RCPT-2026-000001' },
      { paidOn: day },
      { paidAt: new Date() },
    ];
    for (const field of finishedFields) {
      await expect(online({ status, ...field }), Object.keys(field)[0]).rejects.toThrow(
        'Payment_unfinished',
      );
    }
  });
});

describe('Payment_captured', () => {
  it('a captured payment has its payment id, receipt number and exact time', async () => {
    const captured = capture();
    for (const field of ['razorpayPaymentId', 'receiptNumber', 'paidAt']) {
      await expect(online({ ...captured, [field]: null }), field).rejects.toThrow(
        'Payment_captured',
      );
    }
    await online(captured);
  });

  it('nothing else has a payment id', async () => {
    const { razorpayPaymentId, receiptNumber, paidAt } = capture();
    const proof = { razorpayPaymentId, receiptNumber, paidAt };
    await expect(pay(proof)).rejects.toThrow('Payment_captured');
    await expect(online({ status: 'PENDING', ...proof })).rejects.toThrow('Payment_captured');
    await expect(online({ status: 'FAILED', ...proof })).rejects.toThrow('Payment_captured');
    await pay({ receiptNumber, paidAt });
  });
});

describe('Payment_ending', () => {
  it('only a payment recorded by hand is reversed', async () => {
    const reversed = {
      status: 'REVERSED',
      paidOn: day,
      reversedAt: new Date(),
      reversalReason: 'Typo',
    } as const;
    await expect(online(reversed)).rejects.toThrow('Payment_ending');
    await pay(reversed);
  });
});

describe('Payment_not_refunded', () => {
  // A refund through Razorpay pays out the lease's credit or deposit (piece 38): the payment
  // itself stays SUCCEEDED, and its receipt valid.
  it('no payment is ever REFUNDED, online or not', async () => {
    await expect(online({ ...capture(), status: 'REFUNDED' })).rejects.toThrow(
      'Payment_not_refunded',
    );
    const { id } = await online(capture());
    await expect(
      prisma.payment.update({ where: { id }, data: { status: 'REFUNDED' } }),
    ).rejects.toThrow('Payment_not_refunded');
    await expect(pay({ status: 'REFUNDED' })).rejects.toThrow(/Payment_(ending|not_refunded)/);
  });
});

describe('Payment_capture_problem', () => {
  const captureProblem = 'Razorpay reports ₹4 captured as pay_test_1, but this order is for ₹5';

  it('only a FAILED payment has one', async () => {
    await expect(pay({ captureProblem })).rejects.toThrow('Payment_capture_problem');
    await expect(online({ captureProblem })).rejects.toThrow('Payment_capture_problem');
    await expect(online({ ...capture(), captureProblem })).rejects.toThrow(
      'Payment_capture_problem',
    );
    await online({ status: 'FAILED', captureProblem });
  });

  it('a payment that has one can never become paid', async () => {
    const { id } = await online({ status: 'FAILED', captureProblem });
    await expect(prisma.payment.update({ where: { id }, data: capture() })).rejects.toThrow(
      'Payment_capture_problem',
    );
  });
});

describe('Payment_capture_resolution', () => {
  const captureProblem = 'Razorpay reports ₹4 captured as pay_test_1, but this order is for ₹5';
  const captureResolvedAt = new Date();
  const captureResolutionNote = 'Refunded in the Razorpay dashboard';
  const refused = 'Payment_capture_resolution';

  it('is a day and a note together, and only on a payment with a problem', async () => {
    const failed = (row: Partial<PaymentRow>) => online({ status: 'FAILED', ...row });
    await expect(failed({ captureProblem, captureResolvedAt })).rejects.toThrow(refused);
    await expect(failed({ captureProblem, captureResolutionNote })).rejects.toThrow(refused);
    await expect(failed({ captureResolvedAt, captureResolutionNote })).rejects.toThrow(refused);
    await failed({ captureProblem, captureResolvedAt, captureResolutionNote });
  });

  it('a resolved one still can never become paid, nor lose its problem', async () => {
    const { id } = await online({
      status: 'FAILED',
      captureProblem,
      captureResolvedAt,
      captureResolutionNote,
    });
    const change = (data: Prisma.PaymentUpdateInput) =>
      prisma.payment.update({ where: { id }, data });
    await expect(change(capture())).rejects.toThrow('Payment_capture_problem');
    await expect(change({ captureProblem: null })).rejects.toThrow(refused);
  });
});

describe('an online payment`s whole life', () => {
  it('goes PENDING, FAILED, then SUCCEEDED when the money arrives late, and ends there', async () => {
    const { id } = await online();
    const change = (data: Prisma.PaymentUpdateInput) =>
      prisma.payment.update({ where: { id }, data });
    await change({ status: 'FAILED', failureReason: 'Expired' });
    expect(await change(capture())).toMatchObject({ amountPaise: 500, paidOn: day });
    await expect(change({ status: 'REFUNDED' })).rejects.toThrow('Payment_not_refunded');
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
