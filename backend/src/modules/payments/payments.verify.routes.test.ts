import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addOnlineOrder, capture, fail, moneyRows } from '../../test/onlinePaymentHelpers.js';
import {
  mePost,
  portalWorld,
  recordCash,
  signedCheckout,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { reconcilePending } from './payments.reconcile.js';

// Piece 35b: the browser says the tenant has paid (POST /me/payments/:id/verify). NOW is 12:00
// on 10 Dec in India. Priya pays ₹10,000 of a ₹31,000 invoice she shares with Arjun.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const AMOUNT = 1_000_000;
const REFUSED =
  "We couldn't confirm this payment. If you were charged, it will appear here within about 30 minutes.";

let world: PortalWorld;
let priya: string; // access tokens
let invoiceId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
  fakeRazorpay.reset();
  world = await portalWorld();
  priya = await tokenOf(world.priya);
  invoiceId = await addInvoice(world.home, 901, { totalPaise: 3_100_000 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function open(ageMinutes = 5) {
  return addOnlineOrder(invoiceId, AMOUNT, { ageMinutes, payer: world.priya });
}

function verify(paymentId: string, body: object, token = priya) {
  return mePost(token, `/payments/${paymentId}/verify`, body);
}

describe('what the tenant is told', () => {
  it('PAID: applied now, with the receipt and the whole invoice; the tenant is the actor', async () => {
    const { id, orderId } = await open();
    const paid = fakeRazorpay.addPayment(orderId);

    const res = await verify(id, signedCheckout(orderId, paid.id));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['invoice', 'outcome', 'payment']);
    expect(res.body).toMatchObject({
      outcome: 'PAID',
      payment: {
        id,
        status: 'SUCCEEDED',
        amountPaise: AMOUNT,
        receiptNumber: 'RCPT-2026-000001',
        payer: { name: 'Priya Sharma', isMe: true },
        invoice: { id: invoiceId, status: 'PARTIALLY_PAID' },
      },
      invoice: {
        id: invoiceId,
        status: 'PARTIALLY_PAID',
        paidPaise: AMOUNT,
        pendingPaise: 0,
        availablePaise: 2_100_000,
        payments: [{ id, status: 'SUCCEEDED' }],
      },
    });
    // No ids of Razorpay's, as everywhere in the portal.
    expect(res.text).not.toContain(orderId);
    expect(res.text).not.toContain(paid.id);
    expect(await prisma.auditLog.findMany({ where: { entityId: id } })).toMatchObject([
      { action: 'PAYMENT_SUCCEEDED', actorType: 'TENANT', ip: expect.any(String) },
    ]);
    await expectLedgerConsistent(world.home);
  });

  it('a second call changes nothing, and doesn`t ask Razorpay again', async () => {
    const { id, orderId } = await open();
    const body = signedCheckout(orderId, fakeRazorpay.addPayment(orderId).id);
    const first = await verify(id, body);
    const before = await moneyRows();
    const second = await verify(id, body);
    expect([second.status, second.body]).toEqual([200, first.body]);
    expect(await moneyRows()).toEqual(before);
    expect(fakeRazorpay.asked).toEqual([orderId]);
  });

  it('PAID when the webhook was first, or comes while we`re asking', async () => {
    const first = await open();
    await capture(first.id);
    const told = await verify(first.id, signedCheckout(first.orderId, 'pay_1'));
    expect(told.body).toMatchObject({ outcome: 'PAID' });
    expect(fakeRazorpay.asked).toEqual([]);

    const second = await open();
    vi.spyOn(fakeRazorpay, 'fetchOrderPayments').mockImplementationOnce(async () => {
      await capture(second.id);
      return [];
    });
    const meanwhile = await verify(second.id, signedCheckout(second.orderId, 'pay_2'));
    expect(meanwhile.body).toMatchObject({ outcome: 'PAID' });
    await expectLedgerConsistent(world.home);
  });

  // However old the order is: they have just paid it, so verify never gives up on it.
  it.each([5, 30, 60, 300])('CONFIRMING while it isn`t collected (%i minutes)', async (age) => {
    const { id, orderId } = await open(age);
    const approved = fakeRazorpay.addPayment(orderId, { status: 'authorized' });
    const before = await moneyRows();
    const res = await verify(id, signedCheckout(orderId, approved.id));
    expect([res.status, res.body.outcome, res.body.payment.status]).toEqual([
      200,
      'CONFIRMING',
      'PENDING',
    ]);
    expect(await moneyRows()).toEqual(before);
  });

  it.each([5, 60, 300])(
    'CONFIRMING, not an error, when Razorpay doesn`t answer (%i minutes); the poll finishes it',
    async (age) => {
      const { id, orderId } = await open(age);
      const paid = fakeRazorpay.addPayment(orderId);
      fakeRazorpay.failNext();
      const res = await verify(id, signedCheckout(orderId, paid.id));
      expect([res.status, res.body.outcome]).toEqual([200, 'CONFIRMING']);
      expect(res.body.invoice).toMatchObject({ paidPaise: 0, pendingPaise: AMOUNT });

      const later = new Date(Date.now() + 15 * 60_000);
      expect(await reconcilePending(later)).toMatchObject({ applied: 1 });
      const again = await verify(id, signedCheckout(orderId, paid.id));
      expect(again.body.outcome).toBe('PAID');
    },
  );

  it('our own bug is a 500, not "confirming"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id, orderId } = await open();
    fakeRazorpay.failNext(new Error('HTTP 404'));
    expect((await verify(id, signedCheckout(orderId, 'pay_1'))).status).toBe(500);
  });

  it('paid after we gave up on the order: CONFIRMING until it`s collected, then PAID', async () => {
    const { id, orderId } = await open(40);
    await fail(id);
    const body = signedCheckout(orderId, 'pay_late');
    expect((await verify(id, body)).body).toMatchObject({
      outcome: 'CONFIRMING',
      payment: { status: 'FAILED' },
    });
    fakeRazorpay.addPayment(orderId, { id: 'pay_late' });
    expect((await verify(id, body)).body).toMatchObject({
      outcome: 'PAID',
      payment: { status: 'SUCCEEDED', failureReason: null },
    });
    await expectLedgerConsistent(world.home);
  });

  it('NEEDS_CHECK when Razorpay took another amount: nothing is applied', async () => {
    const { id, orderId } = await open();
    const paid = fakeRazorpay.addPayment(orderId, { amountPaise: AMOUNT - 100 });
    const res = await verify(id, signedCheckout(orderId, paid.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'NEEDS_CHECK',
      payment: { status: 'NEEDS_CHECK' },
      invoice: { paidPaise: 0, pendingPaise: 0 },
    });
  });
});

describe('what it refuses', () => {
  it('a wrong signature: 400, nothing changes and Razorpay isn`t asked', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id, orderId } = await open();
    const other = await open(); // mine too, and really paid
    const paid = fakeRazorpay.addPayment(orderId);
    const otherPaid = fakeRazorpay.addPayment(other.orderId);
    const good = signedCheckout(orderId, paid.id);
    const before = await moneyRows();
    for (const body of [
      { ...good, razorpaySignature: 'x' },
      { ...good, razorpayPaymentId: otherPaid.id }, // signed for another payment
      signedCheckout(other.orderId, otherPaid.id), // genuine, for my other order
      signedCheckout(orderId, paid.id, env.RAZORPAY_WEBHOOK_SECRET), // the wrong one of our secrets
    ]) {
      const res = await verify(id, body);
      expect([res.status, res.body.error]).toEqual([400, { message: REFUSED }]);
    }
    expect(await moneyRows()).toEqual(before);
    expect(fakeRazorpay.asked).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('invalid signature'), {
      paymentId: id,
    });
  });

  it('a payment that isn`t mine, or wasn`t online: 404, whatever the signature', async () => {
    const { id, orderId } = await open();
    const body = signedCheckout(orderId, fakeRazorpay.addPayment(orderId).id);
    const cash = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    const tokens = { arjun: await tokenOf(world.arjun), meera: await tokenOf(world.meera) };
    for (const res of [
      await verify(id, body, tokens.arjun), // a roommate, who can see it but didn't pay it
      await verify(id, body, tokens.meera),
      await verify(cash, body),
      await verify(randomUUID(), body),
      await verify('abc', body),
    ]) {
      expect([res.status, res.body.error]).toEqual([
        404,
        { code: 'NOT_FOUND', message: 'Payment not found' },
      ]);
    }
    expect(fakeRazorpay.asked).toEqual([]);
  });

  it('the Owner, nobody, and a body it doesn`t know', async () => {
    const { id, orderId } = await open();
    const body = signedCheckout(orderId, 'pay_1');
    expect((await verify(id, body, world.owner)).status).toBe(403);
    expect((await request(app).post(`/api/v1/me/payments/${id}/verify`).send(body)).status).toBe(
      401,
    );
    for (const [wrong, path] of [
      [{ razorpaySignature: 'x' }, ['razorpayPaymentId']],
      [{ ...body, razorpaySignature: '' }, ['razorpaySignature']],
      [{ ...body, razorpayOrderId: orderId }, []], // we use our own
    ] as const) {
      const res = await verify(id, wrong);
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toEqual(path);
    }
  });
});
