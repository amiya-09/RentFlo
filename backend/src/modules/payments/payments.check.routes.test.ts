import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { addOnlineOrder, capture, fail, moneyRows } from '../../test/onlinePaymentHelpers.js';
import { recordCash, tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 34b: the Owner asks Razorpay now (POST /payments/:id/check). NOW is 12:00 on 10 Dec in
// India. The ₹60,000 deposit invoice is being paid online, which blocks ending the lease.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const DEPOSIT = 6_000_000;

let owner: string;
let priya: string;
let leaseId: string;
let invoiceId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
  fakeRazorpay.reset();
  owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }], {
    startDate: '2026-12-01',
    endDate: '2027-10-31',
    depositPaise: DEPOSIT,
  });
  invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function check(paymentId: string, token = owner) {
  return api(token).post(`/payments/${paymentId}/check`, {});
}

async function actionsOf(paymentId: string): Promise<string[]> {
  const { items } = (await api(owner).get('/payments')).body;
  return items.find((item: { id: string }) => item.id === paymentId).allowedActions;
}

describe('POST /payments/:id/check', () => {
  it('PAID: applied now, with the receipt and the invoice; the Owner is the actor', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, DEPOSIT);
    expect(await actionsOf(id)).toEqual(['CHECK']);
    fakeRazorpay.addPayment(orderId);

    const res = await check(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['invoice', 'outcome', 'payment', 'releasableAt']);
    expect(res.body).toMatchObject({
      outcome: 'PAID',
      releasableAt: null,
      payment: {
        id,
        status: 'SUCCEEDED',
        receiptNumber: 'RCPT-2026-000001',
        allowedActions: [],
        invoice: { id: invoiceId, status: 'PAID' },
      },
      invoice: { id: invoiceId, status: 'PAID', paidPaise: DEPOSIT, pendingPaise: 0 },
    });
    expect(await prisma.auditLog.findMany({ where: { entityId: id } })).toMatchObject([
      {
        action: 'PAYMENT_SUCCEEDED',
        actorType: 'OWNER',
        actorUserId: expect.any(String),
        ip: expect.any(String),
      },
    ]);
    await expectLedgerConsistent(leaseId);

    // Again, as when a webhook got there first: the same answer, and nobody is asked.
    const before = await moneyRows();
    expect((await check(id)).body).toEqual(res.body);
    expect(await moneyRows()).toEqual(before);
    expect(fakeRazorpay.asked).toHaveLength(1);
  });

  it('NOT_PAID: released at once, however young; then the lease can be ended', async () => {
    const { id } = await addOnlineOrder(invoiceId, DEPOSIT);
    const end = () => api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-10' });
    const refused = await end();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('PAYMENT_IN_PROGRESS');

    const res = await check(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'NOT_PAID',
      releasableAt: null,
      payment: {
        status: 'FAILED',
        failureReason: 'No payment was made.',
        allowedActions: ['CHECK'], // "I paid, but it says failed"
      },
      invoice: { status: 'ISSUED', pendingPaise: 0, availablePaise: DEPOSIT },
    });
    expect(await prisma.auditLog.findMany({ where: { entityId: id } })).toMatchObject([
      { action: 'PAYMENT_FAILED', actorType: 'OWNER', ip: expect.any(String) },
    ]);
    const ended = await end();
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
  });

  it('IN_PROGRESS while the bank has approved it, with the time from which it can be released', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, DEPOSIT, { ageMinutes: 59 });
    const approved = fakeRazorpay.addPayment(orderId, { status: 'authorized' });
    const before = await moneyRows();
    const res = await check(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'IN_PROGRESS',
      releasableAt: '2026-12-10T06:31:00.000Z', // 60 minutes after the order
      payment: { status: 'PENDING', allowedActions: ['CHECK'] },
      invoice: { pendingPaise: DEPOSIT },
    });
    expect(await moneyRows()).toEqual(before);

    vi.setSystemTime(new Date(res.body.releasableAt));
    expect((await check(id)).body).toMatchObject({ outcome: 'NOT_PAID', releasableAt: null });

    // And if it's collected after all, the same button finds it.
    approved.status = 'captured';
    expect((await check(id)).body).toMatchObject({
      outcome: 'PAID',
      invoice: { status: 'PAID' },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('CAPTURE_PROBLEM, and no CHECK button on a flagged payment', async () => {
    const { id, orderId } = await addOnlineOrder(invoiceId, DEPOSIT);
    fakeRazorpay.addPayment(orderId, { amountPaise: 100 });
    const res = await check(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'CAPTURE_PROBLEM',
      releasableAt: null,
      payment: {
        status: 'FAILED',
        captureProblem: expect.stringContaining('₹1 '),
        allowedActions: ['RESOLVE_CAPTURE_PROBLEM'],
      },
      invoice: { paidPaise: 0, pendingPaise: 0 },
    });
    const note = 'Refunded in the dashboard';
    await api(owner).post(`/payments/${id}/resolve-capture-problem`, { note });
    expect((await check(id)).body).toMatchObject({
      outcome: 'CAPTURE_PROBLEM',
      payment: { captureResolutionNote: note, allowedActions: [] },
    });
  });

  it('502 while Razorpay doesn`t answer, and nothing has changed', async () => {
    const { id } = await addOnlineOrder(invoiceId, DEPOSIT, { ageMinutes: 59 });
    const before = await moneyRows();
    fakeRazorpay.failNext();
    const res = await check(id);
    expect(res.status).toBe(502);
    expect(res.body.error).toEqual({
      code: 'GATEWAY_ERROR',
      message: "Razorpay didn't answer. Try again in a minute.",
    });
    expect(await moneyRows()).toEqual(before);
  });

  it('refuses what Razorpay knows nothing about, and an unknown or malformed id', async () => {
    const cash = await recordCash(owner, invoiceId, priya, 100_000);
    const { id: refunded } = await addOnlineOrder(invoiceId, 100_000);
    await capture(refunded);
    await prisma.payment.update({ where: { id: refunded }, data: { status: 'REFUNDED' } });
    for (const [id, message] of [
      [cash, 'Only an online payment can be checked with Razorpay.'],
      [refunded, 'This payment was refunded, so there is nothing to check.'],
    ] as const) {
      const res = await check(id);
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({ code: 'INVALID_STATUS', message });
      expect(await actionsOf(id)).not.toContain('CHECK');
    }
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const res = await check(id);
      expect(res.status, id).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Payment not found' });
    }
    expect(fakeRazorpay.asked).toEqual([]);
  });

  it('is for the Owner only', async () => {
    const { id } = await addOnlineOrder(invoiceId, DEPOSIT);
    expect((await check(id, await tokenOf(priya))).status).toBe(403);
    expect((await request(app).post(`/api/v1/payments/${id}/check`)).status).toBe(401);
    expect(fakeRazorpay.asked).toEqual([]);
    await fail(id); // a payment that failed can be checked, by the same people
    expect((await check(id)).status).toBe(200);
  });
});
