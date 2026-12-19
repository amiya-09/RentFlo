import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import {
  capture,
  captureOf,
  fail,
  moneyRows,
  payIdOf,
  SYSTEM,
} from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { applyCapturedPayment, captureMismatch } from './payments.capture.js';
import { lockPayment } from './payments.reads.js';

// Piece 31b: applyCapturedPayment, against the test Postgres. Nothing calls it yet, so the
// tests do, as the webhook will. NOW is 12:00 on 10 Dec in India. Invoices are ₹10,000
// (1,000,000 paise) unless a test says otherwise. The races are in payments.capture.races.test.ts,
// a payment still pending when its lease ended in payments.afterEnd.test.ts.

const NOW = '2026-12-10T06:30:00.000Z';

// Wrapped in vi.fn, so one test can hand the function an outdated read.
vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return { ...actual, lockPayment: vi.fn(actual.lockPayment) };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

// Priya's lease on flat 101, with Rahul as a roommate.
async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    status,
    [
      { tenantId: priya, role: 'PRIMARY' },
      { tenantId: rahul, role: 'CO_TENANT' },
    ],
    fixture,
  );
  return { owner, priya, rahul, leaseId };
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function creditOf(leaseId: string) {
  return (await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).creditBalancePaise;
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

function paymentOf(id: string) {
  return prisma.payment.findUniqueOrThrow({ where: { id } });
}

// An online payment that had already been given up on when its money arrived.
async function failedPayment(invoiceId: string, amountPaise: number) {
  const id = await addPendingPayment(invoiceId, amountPaise);
  expect(await fail(id)).toEqual({ outcome: 'FAILED' });
  return id;
}

describe('captureMismatch', () => {
  const payment = { razorpayOrderId: 'order_1', amountPaise: 1_500_000 };
  const report = {
    razorpayPaymentId: 'pay_1',
    orderId: 'order_1',
    amountPaise: 1_500_000,
    currency: 'INR',
    capturedAt: new Date(),
  };

  it('is null when order, currency and amount are the payment`s', () => {
    expect(captureMismatch(payment, report)).toBeNull();
  });

  it('names the first difference: order, then currency, then amount', () => {
    const wrongAmount = { ...report, amountPaise: 1_400_000 };
    const wrongCurrency = { ...wrongAmount, currency: 'USD' };
    expect(captureMismatch(payment, wrongAmount)).toBe(
      'Razorpay reports ₹14,000 captured as pay_1, but this payment is for ₹15,000.',
    );
    expect(captureMismatch(payment, { ...report, amountPaise: 1_500_001 })).toBe(
      'Razorpay reports ₹15,000.01 captured as pay_1, but this payment is for ₹15,000.',
    );
    expect(captureMismatch(payment, wrongCurrency)).toBe(
      'Razorpay reports pay_1 captured in USD, but this payment is in INR.',
    );
    expect(captureMismatch(payment, { ...wrongCurrency, orderId: 'order_2' })).toBe(
      "Razorpay reports pay_1 for order order_2, but this payment's order is order_1.",
    );
  });
});

describe('applyCapturedPayment: a payment in progress', () => {
  it('pays the invoice in full, although its own money was reserved; audited', async () => {
    const { leaseId, priya } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await addPendingPayment(invoiceId, 1_000_000);
    // An attempt that failed first: the tenant tried another card on the same order.
    await prisma.payment.update({ where: { id }, data: { failureReason: 'Card declined' } });
    // 00:30 on 10 December in India, still the 9th in UTC.
    const capturedAt = new Date('2026-12-09T19:00:00.000Z');

    expect(await capture(id, { capturedAt })).toEqual({
      outcome: 'APPLIED',
      receiptNumber: 'RCPT-2026-000001',
      appliedPaise: 1_000_000,
    });
    expect(await paymentOf(id)).toMatchObject({
      status: 'SUCCEEDED',
      appliedPaise: 1_000_000,
      receiptNumber: 'RCPT-2026-000001',
      razorpayPaymentId: payIdOf(id),
      paidOn: fromDateOnly('2026-12-10'),
      paidAt: capturedAt,
      paidByTenantId: priya,
      failureReason: null,
    });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await creditOf(leaseId)).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'PAYMENT_SUCCEEDED' },
    });
    expect(audit).toMatchObject({
      actorType: 'SYSTEM',
      entityType: 'PAYMENT',
      entityId: id,
      before: { status: 'PENDING', failureReason: 'Card declined' },
      after: {
        receiptNumber: 'RCPT-2026-000001',
        razorpayPaymentId: payIdOf(id),
        invoiceNumber: 'INV-2026-000901',
        paidOn: '2026-12-10',
        creditCreatedPaise: 0,
      },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('two roommates pay a part each; on a deposit invoice both are collected', async () => {
    const { leaseId, rahul } = await setup('ACTIVE', { depositPaise: 6_000_000 });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: 6_000_000 });
    const hers = await addPendingPayment(invoiceId, 4_000_000);
    const his = await addPendingPayment(invoiceId, 2_000_000, rahul);

    expect(await capture(hers)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 4_000_000 });
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 4_000_000]);
    expect(await depositOf(leaseId)).toEqual(['PENDING', 4_000_000]);
    await expectLedgerConsistent(leaseId);

    expect(await capture(his)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 2_000_000 });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 6_000_000]);
    expect(await depositOf(leaseId)).toEqual(['HELD', 6_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('numbers the receipt in the year it`s recorded, and dates it the day it was captured', async () => {
    const { leaseId } = await setup();
    const id = await addPendingPayment(await addInvoice(leaseId, 901), 1_000_000);
    vi.setSystemTime(new Date('2027-01-01T04:00:00.000Z'));
    const capturedAt = new Date('2026-12-31T10:00:00.000Z');
    expect(await capture(id, { capturedAt })).toMatchObject({ receiptNumber: 'RCPT-2027-000001' });
    expect((await paymentOf(id)).paidOn).toEqual(fromDateOnly('2026-12-31'));
  });
});

describe('applyCapturedPayment: reported again', () => {
  it('the same capture changes nothing the second time', async () => {
    const { leaseId } = await setup();
    const id = await addPendingPayment(await addInvoice(leaseId, 901), 1_000_000);
    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED' });
    const before = await moneyRows();
    expect(await capture(id)).toEqual({ outcome: 'ALREADY_APPLIED' });
    expect(await moneyRows()).toEqual(before);
  });

  it('a second Razorpay payment on a paid order isn`t applied, and says so', async () => {
    const { leaseId } = await setup();
    const id = await addPendingPayment(await addInvoice(leaseId, 901), 1_000_000);
    await capture(id);
    const before = await moneyRows();
    expect(await capture(id, { razorpayPaymentId: 'pay_other' })).toEqual({
      outcome: 'OTHER_CAPTURE',
    });
    expect(await moneyRows()).toEqual(before);
  });

  it('paid after we read it as pending: undoes only its own step, keeps the caller`s rows', async () => {
    const { leaseId } = await setup();
    const id = await addPendingPayment(await addInvoice(leaseId, 901), 1_000_000);
    // What a request without the Lease lock would have read a moment before the first capture.
    const outdated = await prisma.$transaction((tx) => lockPayment(tx, id));
    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED' });
    const before = await moneyRows();
    const report = await captureOf(id);

    vi.mocked(lockPayment).mockResolvedValueOnce(outdated);
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.webhookEvent.create({
        data: { provider: 'RAZORPAY', eventId: 'evt_1', eventType: 'order.paid', payload: {} },
      });
      return applyCapturedPayment(tx, id, report, SYSTEM);
    });

    expect(outcome).toEqual({ outcome: 'ALREADY_APPLIED' });
    expect(await prisma.webhookEvent.count({ where: { eventId: 'evt_1' } })).toBe(1);
    // The receipt number it had taken went back: the Counter is in these rows.
    expect(await moneyRows()).toEqual(before);
  });
});

describe('applyCapturedPayment: money that arrives late', () => {
  it('a roommate paid part meanwhile: the invoice takes what`s free, the rest pays the next one', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await failedPayment(invoiceId, 1_000_000);
    const other = await addPendingPayment(invoiceId, 400_000);
    await capture(other);
    const next = await addInvoice(leaseId, 902, { dueDate: '2027-01-05' });

    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 600_000 });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await stateOf(next)).toEqual(['PARTIALLY_PAID', 400_000]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'PAYMENT_SUCCEEDED', entityId: id },
    });
    expect(audit.before).toMatchObject({ status: 'FAILED' });
    expect(audit.after).toMatchObject({
      creditCreatedPaise: 400_000,
      creditApplied: [{ invoiceId: next, amountPaise: 400_000 }],
    });
    await expectLedgerConsistent(leaseId);
  });

  it('a roommate is paying right now: their reservation still counts', async () => {
    const { leaseId, rahul } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const late = await failedPayment(invoiceId, 1_000_000);
    const his = await addPendingPayment(invoiceId, 700_000, rahul);

    expect(await capture(late)).toMatchObject({ appliedPaise: 300_000 });
    expect(await creditOf(leaseId)).toBe(700_000); // waits: the rest is promised to Rahul
    expect(await capture(his)).toMatchObject({ appliedPaise: 700_000 });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await creditOf(leaseId)).toBe(700_000);
    await expectLedgerConsistent(leaseId);
  });

  it('the invoice is PAID by now: all of it becomes credit', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await failedPayment(invoiceId, 1_000_000);
    await capture(await addPendingPayment(invoiceId, 1_000_000));
    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect(await creditOf(leaseId)).toBe(1_000_000);
    await expectLedgerConsistent(leaseId);
  });

  it.each([
    ['being settled: it joins the deposit', 2_000_000, ['IN_SETTLEMENT', 6_000_000], 0],
    ['SETTLED: it waits on the lease to be refunded', 0, ['SETTLED', 0], 4_000_000],
  ])(
    'the end closed its deposit invoice, deposit %s',
    async (_, paidPaise, deposit, waitingCredit) => {
      const { owner, leaseId } = await setup('ACTIVE', { depositPaise: 6_000_000 });
      const invoiceId = await addInvoice(leaseId, 901, {
        type: 'DEPOSIT',
        status: paidPaise === 0 ? 'ISSUED' : 'PARTIALLY_PAID',
        totalPaise: 6_000_000,
        paidPaise,
      });
      const id = await failedPayment(invoiceId, 4_000_000);
      // December's rent is billed by the end, so nothing else is owed on this lease only if
      // it's paid: pay whatever the end bills, then start counting.
      const ended = await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-10' });
      expect(ended.status, JSON.stringify(ended.body)).toBe(200);
      for (const billed of ended.body.moveOut.invoices as { id: string; amountPaise: number }[]) {
        await capture(await addPendingPayment(billed.id, billed.amountPaise));
      }

      expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
      expect(await stateOf(invoiceId)).toEqual(['CLOSED', paidPaise]); // not reopened
      expect(await depositOf(leaseId)).toEqual(deposit);
      expect(await creditOf(leaseId)).toBe(waitingCredit);
      await expectLedgerConsistent(leaseId);
    },
  );

  it('a deposit change voided its invoice: the credit pays the new deposit invoice', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: 6_000_000 });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: 6_000_000 });
    const id = await failedPayment(invoiceId, 1_000_000);
    const changed = await api(owner).post(`/leases/${leaseId}/deposit-amount`, {
      depositPaise: 5_000_000,
      reason: 'Agreed on the phone',
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);

    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await stateOf(invoiceId)).toEqual(['VOID', 0]);
    const newInvoice: string = changed.body.depositChange.newInvoice.id;
    expect(await stateOf(newInvoice)).toEqual(['PARTIALLY_PAID', 1_000_000]);
    expect(await depositOf(leaseId)).toEqual(['PENDING', 1_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('a deposit change closed its part-paid invoice: the new one is paid, the rest is credit', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: 6_000_000 });
    const invoiceId = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: 6_000_000,
      paidPaise: 2_000_000,
    });
    const id = await failedPayment(invoiceId, 4_000_000);
    const changed = await api(owner).post(`/leases/${leaseId}/deposit-amount`, {
      depositPaise: 5_000_000,
      reason: 'Agreed on the phone',
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(await stateOf(invoiceId)).toEqual(['CLOSED', 2_000_000]);

    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await stateOf(invoiceId)).toEqual(['CLOSED', 2_000_000]); // not reopened
    const newInvoice: string = changed.body.depositChange.newInvoice.id;
    expect(await stateOf(newInvoice)).toEqual(['PAID', 3_000_000]);
    expect(await depositOf(leaseId)).toEqual(['HELD', 5_000_000]); // what was agreed, no more
    expect(await creditOf(leaseId)).toBe(1_000_000);
    await expectLedgerConsistent(leaseId);
  });

  it('a deposit invoice left open after the end takes nothing, instead of a refusal', async () => {
    const { owner, leaseId } = await setup('ACTIVE', {
      depositPaise: 6_000_000,
      startDate: '2026-12-01',
      endDate: '2027-10-31',
    });
    const invoiceId = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: 6_000_000,
      paidPaise: 2_000_000,
    });
    const id = await failedPayment(invoiceId, 1_000_000);
    await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-10' });
    // Can't happen through the API: a row as if ending hadn't closed it.
    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: 'PARTIALLY_PAID', closedAt: null },
    });
    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 2_000_000]);
  });

  it('an archived member`s lease: accepted, and refunded without unarchiving them', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await failedPayment(invoiceId, 1_000_000);
    await capture(await addPendingPayment(invoiceId, 1_000_000));
    const archived = await api(owner).post(`/tenants/${priya}/archive`, {});
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    expect(await creditOf(leaseId)).toBe(1_000_000);
    const refunded = await api(owner).post(`/leases/${leaseId}/credit/refunds`, {
      requestId: randomUUID(),
      amountPaise: 1_000_000,
      method: 'UPI',
      paidOn: '2026-12-10',
      payeeTenantId: priya,
      reference: 'UTR 4021 7788 1290',
    });
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    expect(await creditOf(leaseId)).toBe(0);
    await expectLedgerConsistent(leaseId);
  });
});

describe('applyCapturedPayment: a capture that doesn`t match', () => {
  it.each([
    ['the amount', { amountPaise: 900_000 }, 'Razorpay reports ₹9,000 captured as'],
    ['the currency', { currency: 'USD' }, 'captured in USD'],
    ['the order', { orderId: 'order_other' }, 'for order order_other'],
  ])('%s: nothing applied, FAILED and flagged, the invoice free again', async (_, change, says) => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await addCredit(leaseId, 400_000); // waits: the whole invoice is reserved

    const result = await capture(id, change);
    expect(result).toEqual({ outcome: 'MISMATCH', problem: expect.stringContaining(says) });
    const problem = result.outcome === 'MISMATCH' ? result.problem : '';
    expect(await paymentOf(id)).toMatchObject({
      status: 'FAILED',
      captureProblem: problem,
      appliedPaise: 0,
      receiptNumber: null,
      razorpayPaymentId: null,
      paidOn: null,
    });
    // Only the waiting credit moved, because the reservation is gone.
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 400_000]);
    expect(await prisma.counter.count()).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_FAILED' } });
    expect(audit).toMatchObject({
      entityId: id,
      reason: problem,
      before: { status: 'PENDING' },
      after: { captureProblem: problem, creditApplied: [{ amountPaise: 400_000 }] },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('reported again it stays unapplied, also once it matches and once recorded by hand', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: 1_500_000 });
    const id = await addPendingPayment(invoiceId, 1_500_000);
    const problem = `Razorpay reports ₹14,000 captured as ${payIdOf(id)}, but this payment is for ₹15,000.`;
    const refused = { outcome: 'MISMATCH', problem };
    const mismatched = { amountPaise: 1_400_000 };

    // 1. The first report.
    expect(await capture(id, mismatched)).toEqual(refused);
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
    const flagged = await moneyRows();
    // 2. The same report again.
    expect(await capture(id, mismatched)).toEqual(refused);
    expect(await moneyRows()).toEqual(flagged);
    // 3. One that does match.
    expect(await capture(id)).toEqual(refused);
    expect(await moneyRows()).toEqual(flagged);

    // 4. The Owner finds it in the Razorpay dashboard and records what arrived.
    const recorded = await api(owner).post(`/invoices/${invoiceId}/payments`, {
      method: 'BANK_TRANSFER',
      amountPaise: 1_400_000,
      paidOn: '2026-12-10',
      payerTenantId: priya,
      reference: payIdOf(id),
      requestId: randomUUID(),
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 1_400_000]);
    const byHand = await moneyRows();
    // 5. Reported once more: still paid only once.
    expect(await capture(id, mismatched)).toEqual(refused);
    expect(await capture(id)).toEqual(refused);
    expect(await moneyRows()).toEqual(byHand);
    await expectLedgerConsistent(leaseId);
  });

  it('a payment that had already expired is flagged too, and stays unapplied', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const id = await failedPayment(invoiceId, 1_000_000); // as the daily re-check finds it
    await addCredit(leaseId, 1); // credit that mustn't move: this payment reserves nothing

    expect(await capture(id, { amountPaise: 999_999 })).toMatchObject({ outcome: 'MISMATCH' });
    expect(await paymentOf(id)).toMatchObject({
      status: 'FAILED',
      failureReason: 'No payment within 30 minutes',
      captureProblem: expect.stringContaining('₹9,999.99'),
    });
    expect(await creditOf(leaseId)).toBe(1);
    const flagged = await moneyRows();
    expect(await capture(id, { amountPaise: 999_999 })).toMatchObject({ outcome: 'MISMATCH' });
    expect(await capture(id)).toMatchObject({ outcome: 'MISMATCH' });
    expect(await moneyRows()).toEqual(flagged);
  });
});
