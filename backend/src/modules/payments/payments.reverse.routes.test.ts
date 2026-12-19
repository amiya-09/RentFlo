import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { fromDateOnly } from '../../lib/dates.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  invoiceNumber,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';

// Piece 25c: POST /payments/:id/reverse, against the real app and test Postgres. The races
// are in payments.reverse.races.test.ts. NOW is 12:00 on 10 Dec in India. Invoices are
// ₹10,000 (1,000,000 paise) unless a test says otherwise.

const NOW = '2026-12-10T06:30:00.000Z';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    status,
    [{ tenantId: priya, role: 'PRIMARY' }],
    fixture,
  );
  return { owner, priya, leaseId };
}

// Records a cash payment through the API and returns the whole response body.
async function pay(token: string, invoiceId: string, payerTenantId: string, amountPaise: number) {
  const res = await api(token).post(`/invoices/${invoiceId}/payments`, {
    method: 'CASH',
    amountPaise,
    paidOn: '2026-12-08',
    payerTenantId,
    requestId: randomUUID(),
  });
  expect(res.status).toBe(201);
  return res.body;
}

function reverse(token: string, paymentId: string, reason = 'Typed the wrong amount') {
  return api(token).post(`/payments/${paymentId}/reverse`, { reason });
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function creditOf(leaseId: string) {
  return (await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).creditBalancePaise;
}

describe('POST /payments/:id/reverse', () => {
  it('reopens the invoice and keeps the payment, its receipt and the reason; audited', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const { payment } = await pay(owner, invoiceId, priya, 1_000_000);

    const res = await reverse(owner, payment.id, '  Typed the wrong amount ');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['credit', 'invoice', 'payment']);
    expect(res.body.payment).toEqual({
      ...payment, // nothing else about it changes
      status: 'REVERSED',
      reversedAt: NOW,
      reversalReason: 'Typed the wrong amount',
      allowedActions: [],
      invoice: { ...payment.invoice, status: 'ISSUED' }, // owed again
    });
    expect(res.body.payment.receiptNumber).toBe('RCPT-2026-000001');
    expect(res.body.credit).toEqual({
      changePaise: 0,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    expect(res.body.invoice).toMatchObject({
      status: 'ISSUED',
      paidPaise: 0,
      balancePaise: 1_000_000,
      availablePaise: 1_000_000,
      payments: [{ id: payment.id, status: 'REVERSED' }], // still on the page
      allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE', 'VOID'],
    });
    await expectLedgerConsistent(leaseId);

    const user = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_REVERSED' } });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: user.id,
      entityType: 'PAYMENT',
      entityId: payment.id,
      reason: 'Typed the wrong amount',
      ip: expect.any(String),
    });
    expect(audit.before).toEqual({ status: 'SUCCEEDED', invoicePaidPaise: 1_000_000 });
    // Exact: toMatchObject would let extra keys through.
    expect(audit.after).toEqual({
      status: 'REVERSED',
      invoicePaidPaise: 0,
      receiptNumber: 'RCPT-2026-000001',
      leaseId,
      invoiceId,
      invoiceNumber: invoiceNumber(901),
      method: 'CASH',
      amountPaise: 1_000_000,
      appliedPaise: 1_000_000,
      deposit: null,
      deduction: null,
      creditChangePaise: 0,
      creditApplied: [],
      creditSweep: null,
      creditReturn: null,
    });

    // The corrected entry gets the next number; the reversed one is never reused.
    const again = await pay(owner, invoiceId, priya, 900_000);
    expect(again.payment.receiptNumber).toBe('RCPT-2026-000002');
  });

  it('takes off only what this payment had put on the invoice', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const first = await pay(owner, invoiceId, priya, 400_000);
    await pay(owner, invoiceId, priya, 900_000); // ₹6,000 applied, ₹3,000 credit
    const res = await reverse(owner, first.payment.id);
    // ₹10,000 − ₹4,000 = ₹6,000, then the waiting ₹3,000 pays some of it back.
    expect(res.body.credit).toMatchObject({
      changePaise: 0,
      applied: [{ invoiceId, amountPaise: 300_000 }],
      balancePaise: 0,
    });
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 900_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('refuses a second reversal', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const { payment } = await pay(owner, invoiceId, priya, 400_000);
    expect((await reverse(owner, payment.id)).status).toBe(200);
    const again = await reverse(owner, payment.id);
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'RCPT-2026-000001 is already reversed.',
    });
    expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_REVERSED' } })).toBe(1);
  });

  it('refuses an online payment: the money arrived, so it is refunded instead', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { status: 'PAID' });
    const { id } = await prisma.payment.findFirstOrThrow({ where: { invoiceId } });
    // No endpoint makes one yet, so the cash payment is turned into a captured online one.
    await prisma.payment.update({
      where: { id },
      data: {
        method: 'RAZORPAY',
        razorpayOrderId: 'order_test_1',
        razorpayPaymentId: 'pay_test_1',
        paidByTenantId: priya,
        receiptNumber: 'RCPT-2026-000901',
        paidAt: new Date(),
      },
    });
    const res = await reverse(owner, id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'NOT_REVERSIBLE',
      message: "An online payment can't be reversed: the money arrived, so it has to be refunded.",
    });
    const page = (await api(owner).get(`/invoices/${invoiceId}`)).body.invoice;
    expect(page.payments[0].allowedActions).toEqual([]);
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
  });

  it('refuses a deposit adjustment on a lease with no deposit being settled', async () => {
    // Deductions themselves are in deposits.routes.test.ts; this one has no deposit at all.
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { status: 'PAID' });
    const { id } = await prisma.payment.findFirstOrThrow({ where: { invoiceId } });
    await prisma.payment.update({ where: { id }, data: { method: 'DEPOSIT_ADJUSTMENT' } });
    const res = await reverse(owner, id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease has no deposit to undo a deduction from.',
    });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
  });

  it('refuses while a member is archived: the lease would owe money again', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901);
    const { payment } = await pay(owner, invoiceId, priya, 1_000_000);
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);
    const res = await reverse(owner, payment.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Priya Sharma is archived. Unarchive them before reversing this payment.',
    });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
    expect((await api(owner).post(`/tenants/${priya}/unarchive`, {})).status).toBe(200);
    expect((await reverse(owner, payment.id)).status).toBe(200);
  });

  it('a retry of the recording still gets the payment back, reversed, and records nothing', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const body = {
      method: 'CASH',
      amountPaise: 1_000_000,
      paidOn: '2026-12-08',
      payerTenantId: priya,
      requestId: randomUUID(),
    };
    const first = await api(owner).post(`/invoices/${invoiceId}/payments`, body);
    await reverse(owner, first.body.payment.id);
    const retry = await api(owner).post(`/invoices/${invoiceId}/payments`, body);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ created: false, payment: { status: 'REVERSED' } });
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
  });

  it('refuses bad bodies, unknown ids, tenants and anonymous calls', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const { payment } = await pay(owner, invoiceId, priya, 1_000_000);
    const path = `/payments/${payment.id}/reverse`;
    for (const body of [{}, { reason: '  ' }, { reason: 'x'.repeat(501) }, { reason: 'x', a: 1 }]) {
      expect((await api(owner).post(path, body)).status).toBe(400);
    }
    expect((await reverse(owner, randomUUID())).status).toBe(404);
    expect((await reverse(owner, 'nope')).status).toBe(404);
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await reverse(tenantToken, payment.id)).status).toBe(403);
    const anonymous = await request(app).post(`/api/v1${path}`).send({ reason: 'x' });
    expect(anonymous.status).toBe(401);
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);
  });
});

describe('a payment that created credit', () => {
  it('takes unspent credit back with a REVERSAL row dated today', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const { payment } = await pay(owner, invoiceId, priya, 1_500_000);
    expect(await creditOf(leaseId)).toBe(500_000);

    const res = await reverse(owner, payment.id);
    expect(res.status).toBe(200);
    expect(res.body.credit).toEqual({
      changePaise: -500_000,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
    const rows = await prisma.creditTransaction.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.type, r.amountPaise, r.reason, r.occurredOn])).toEqual([
      ['OVERPAYMENT', 500_000, null, fromDateOnly('2026-12-08')], // the day the money came
      ['REVERSAL', -500_000, 'Typed the wrong amount', fromDateOnly('2026-12-10')],
    ]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_REVERSED' } });
    expect(audit.after).toMatchObject({ creditChangePaise: -500_000 });
    await expectLedgerConsistent(leaseId);

    // Again: "already reversed", not "the credit is spent", though there's none left to take.
    const again = await reverse(owner, payment.id);
    expect(again.body.error.code).toBe('INVALID_STATUS');
  });

  it('refuses when that credit is spent, naming what to reverse first, newest first', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    // ₹9,000 too much: ₹2,000 pays 902, ₹3,000 pays 903, ₹4,000 waits.
    await addInvoice(leaseId, 902, { totalPaise: 200_000, dueDate: '2026-12-11' });
    await addInvoice(leaseId, 903, { totalPaise: 300_000, dueDate: '2026-12-12' });
    const { payment, credit } = await pay(owner, invoiceId, priya, 1_900_000);
    expect(credit.balancePaise).toBe(400_000);

    const res = await reverse(owner, payment.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'CREDIT_SPENT',
      message:
        '₹5,000 of the credit from RCPT-2026-000001 has been used. First reverse: ₹3,000 credit on INV-2026-000903, ₹2,000 credit on INV-2026-000902.',
    });
    expect(await stateOf(invoiceId)).toEqual(['PAID', 1_000_000]);

    // Doing what it says works: the freed credit waits instead of being applied again.
    const [on902, on903] = credit.applied as { paymentId: string }[];
    const one = await reverse(owner, on903!.paymentId);
    expect(one.body.credit).toEqual({
      changePaise: 300_000,
      applied: [],
      balancePaise: 700_000,
      sweptPaise: 0,
    });
    const still = await reverse(owner, payment.id);
    expect(still.body.error.message).toContain(
      '₹2,000 of the credit from RCPT-2026-000001 has been used. First reverse: ₹2,000 credit on INV-2026-000902.',
    );
    await reverse(owner, on902!.paymentId);
    const done = await reverse(owner, payment.id);
    expect(done.status).toBe(200);
    expect(done.body.credit).toEqual({
      changePaise: -900_000,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('names only as many as the gap needs', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    await addInvoice(leaseId, 902, { totalPaise: 200_000, dueDate: '2026-12-11' });
    await addInvoice(leaseId, 903, { totalPaise: 300_000, dueDate: '2026-12-12' });
    const { payment } = await pay(owner, invoiceId, priya, 1_500_000); // all ₹5,000 used
    await addCredit(leaseId, 300_000); // ₹3,000 from elsewhere covers part of it
    const res = await reverse(owner, payment.id);
    expect(res.body.error.message).toBe(
      '₹2,000 of the credit from RCPT-2026-000001 has been used. First reverse: ₹3,000 credit on INV-2026-000903.',
    );
  });

  it('works when all of it was credit and its invoice is VOID by now', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    // A Razorpay order reserves the whole invoice, so the cash all becomes credit. Then the
    // order fails and the untouched invoice is voided.
    const orderId = await addPendingPayment(invoiceId, 1_000_000);
    const { payment } = await pay(owner, invoiceId, priya, 600_000);
    expect(payment.appliedPaise).toBe(0);
    await prisma.payment.update({ where: { id: orderId }, data: { status: 'FAILED' } });
    const voided = await api(owner).post(`/invoices/${invoiceId}/void`, { reason: 'Mistake' });
    expect(voided.status).toBe(200);

    const res = await reverse(owner, payment.id);
    expect(res.status).toBe(200);
    expect(res.body.credit.changePaise).toBe(-600_000);
    expect(await stateOf(invoiceId)).toEqual(['VOID', 0]);
    await expectLedgerConsistent(leaseId);
  });
});

describe('a CREDIT payment', () => {
  it('puts the credit back on the lease, where it waits', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const note = await api(owner).post(`/invoices/${invoiceId}/credit-notes`, {
      amountPaise: 300_000,
      reason: 'Broken lift',
    });
    const { paymentId } = note.body.credit.applied[0];

    const res = await reverse(owner, paymentId, 'Keep it for January');
    expect(res.status).toBe(200);
    expect(res.body.credit).toEqual({
      changePaise: 300_000,
      applied: [],
      balancePaise: 300_000,
      sweptPaise: 0,
    });
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
    const row = await prisma.creditTransaction.findFirstOrThrow({
      where: { type: 'APPLIED_REVERSAL' },
    });
    expect(row).toMatchObject({
      amountPaise: 300_000,
      paymentId,
      reason: 'Keep it for January',
      occurredOn: fromDateOnly('2026-12-10'),
    });
    await expectLedgerConsistent(leaseId, { creditWaits: true });

    const again = await reverse(owner, paymentId);
    expect(again.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This credit payment is already reversed.',
    });
    // The lease's credit statement shows why the balance came back.
    const statement = await api(owner).get(`/leases/${leaseId}/credit`);
    expect(statement.body.items[0]).toMatchObject({
      type: 'APPLIED_REVERSAL',
      amountPaise: 300_000,
      balanceAfterPaise: 300_000,
      reason: 'Keep it for January',
      invoice: { id: invoiceId },
    });
  });

  it('the next invoice issued can pay the same invoice with it again (§2.7)', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    await addCredit(leaseId, 300_000);
    const charge = () =>
      api(owner).post('/invoices', {
        leaseId,
        lines: [{ kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 }],
      });
    expect((await charge()).status).toBe(201); // the credit goes to 901, the oldest
    const { id } = await prisma.payment.findFirstOrThrow({ where: { invoiceId } });

    await reverse(owner, id);
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
    expect(await creditOf(leaseId)).toBe(300_000);
    expect((await charge()).status).toBe(201);
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 300_000]);
    expect(await creditOf(leaseId)).toBe(0);
    await expectLedgerConsistent(leaseId);
  });

  it('so can the hourly job, when it bills the month (§2.7)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { owner, leaseId } = await setup('ACTIVE', { endDate: '2027-11-30' });
    const invoiceId = await addInvoice(leaseId, 901);
    const note = await api(owner).post(`/invoices/${invoiceId}/credit-notes`, {
      amountPaise: 300_000,
      reason: 'Broken lift',
    });
    await reverse(owner, note.body.credit.applied[0].paymentId);
    expect(await creditOf(leaseId)).toBe(300_000);

    await runMonthlyBilling(new Date()); // bills December's rent
    expect(await prisma.invoice.count({ where: { leaseId, type: 'RENT' } })).toBe(1);
    expect(await stateOf(invoiceId)).toEqual(['PARTIALLY_PAID', 300_000]); // not the rent
    expect(await creditOf(leaseId)).toBe(0);

    // A later run that month issues nothing, so it leaves waiting credit alone.
    const { id } = await prisma.payment.findFirstOrThrow({
      where: { invoiceId, status: 'SUCCEEDED' },
    });
    await reverse(owner, id);
    await runMonthlyBilling(new Date());
    expect(await stateOf(invoiceId)).toEqual(['ISSUED', 0]);
    expect(await creditOf(leaseId)).toBe(300_000);
  });
});

describe('deposit invoices', () => {
  const DEPOSIT = 6_000_000; // ₹60,000

  it('takes the money out of the deposit again: HELD goes back to PENDING', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    await pay(owner, invoiceId, priya, 2_000_000);
    const second = await pay(owner, invoiceId, priya, 4_000_000);
    expect(second.invoice.deposit.status).toBe('HELD');

    const res = await reverse(owner, second.payment.id);
    expect(res.status).toBe(200);
    expect(res.body.invoice).toMatchObject({
      status: 'PARTIALLY_PAID',
      deposit: { status: 'PENDING', balancePaise: 2_000_000, requiredPaise: DEPOSIT },
    });
    const deposit = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId },
      include: { transactions: { orderBy: { id: 'asc' } } },
    });
    expect(deposit.transactions[2]).toMatchObject({
      type: 'REVERSAL',
      amountPaise: -4_000_000,
      paymentId: second.payment.id,
      reason: 'Typed the wrong amount',
      occurredOn: fromDateOnly('2026-12-10'),
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_REVERSED' } });
    expect(audit.after).toMatchObject({
      deposit: {
        depositId: deposit.id,
        reversedPaise: 4_000_000,
        balancePaise: 2_000_000,
        status: 'PENDING',
      },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('an overpaid deposit: the deposit loses what it got, the lease its credit', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    const { payment } = await pay(owner, invoiceId, priya, 6_500_000);
    const res = await reverse(owner, payment.id);
    expect(res.body.credit).toEqual({
      changePaise: -500_000,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    expect(res.body.invoice.deposit).toMatchObject({ status: 'PENDING', balancePaise: 0 });
    await expectLedgerConsistent(leaseId);
  });

  it('credit that paid the deposit: both ledgers get their opposite row', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const depositInvoice = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      totalPaise: DEPOSIT,
    });
    const rent = await addInvoice(leaseId, 902);
    const { credit } = await pay(owner, rent, priya, 7_000_000);
    const res = await reverse(owner, credit.applied[0].paymentId);
    expect(res.status).toBe(200);
    expect(res.body.credit).toEqual({
      changePaise: DEPOSIT,
      applied: [],
      balancePaise: DEPOSIT,
      sweptPaise: 0,
    });
    expect(await stateOf(depositInvoice)).toEqual(['ISSUED', 0]);
    expect(await prisma.deposit.findUnique({ where: { leaseId } })).toMatchObject({
      status: 'PENDING',
      balancePaise: 0,
    });
    await expectLedgerConsistent(leaseId, { creditWaits: true });
  });

  // Reversing one while the deposit is IN_SETTLEMENT is allowed (payments.corrections tests).
  it('refuses once the deposit is settled, because the settlement is final', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    const { payment } = await pay(owner, invoiceId, priya, DEPOSIT);
    // Written directly, as if a settlement had refunded all of it.
    // Settled means nothing is left in it (Deposit_settled), so all of it has been refunded.
    const refunded = {
      balancePaise: 0,
      settledAt: new Date(),
      transactions: {
        create: {
          type: 'REFUND',
          amountPaise: -DEPOSIT,
          number: 'RFD-2026-000001',
          requestId: randomUUID(),
          payeeTenantId: priya,
          refundMethod: 'UPI',
          occurredOn: new Date('2026-12-17T00:00:00.000Z'),
        },
      },
    } as const;
    await prisma.deposit.update({ where: { leaseId }, data: { status: 'SETTLED', ...refunded } });
    const res = await reverse(owner, payment.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "This lease's deposit is SETTLED, so money collected for it can't be reversed: the settlement is final.",
    });
    expect(await stateOf(invoiceId)).toEqual(['PAID', DEPOSIT]);
    expect(await prisma.payment.findUnique({ where: { id: payment.id } })).toMatchObject({
      status: 'SUCCEEDED',
      reversedAt: null,
    });
    expect(await prisma.depositTransaction.count({ where: { type: 'REVERSAL' } })).toBe(0);
  });
});
