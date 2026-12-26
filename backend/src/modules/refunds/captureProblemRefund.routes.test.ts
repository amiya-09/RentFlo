import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { capture, moneyRows, payIdOf } from '../../test/onlinePaymentHelpers.js';
import {
  mePost,
  portalWorld,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { finish } from '../../test/razorpayRefundHelpers.js';

// Piece 38c: POST /payments/:id/refund-capture-problem. Razorpay captured ₹4,000 of Priya's
// ₹5,000 order, so none of it is in our books (a capture problem), and the Owner sends it back.
// NOW is 01:30 on 20 Dec in India, still the 19th in UTC.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = '2026-12-19T20:00:00.000Z';
const REASON = 'Your account does not have enough balance to carry out the refund operation.';

let world: PortalWorld;
let invoiceId: string; // ₹10,000 on the home Priya and Arjun share
let flagged: string; // Priya's ₹5,000 order, of which Razorpay captured ₹4,000
let payId: string; // that capture, in Razorpay

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  fakeRazorpay.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  world = await portalWorld();
  invoiceId = await addInvoice(world.home, 901);
  flagged = await addPendingPayment(invoiceId, 500_000, world.priya);
  expect((await capture(flagged, { amountPaise: 400_000 })).outcome).toBe('MISMATCH');
  const { razorpayOrderId } = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
  fakeRazorpay.addOrder(razorpayOrderId!, 500_000);
  // An earlier attempt was declined; then Razorpay took the wrong amount.
  fakeRazorpay.addPayment(razorpayOrderId!, { id: 'pay_declined', status: 'failed' });
  payId = fakeRazorpay.addPayment(razorpayOrderId!, {
    id: payIdOf(flagged),
    amountPaise: 400_000,
  }).id;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function refund(paymentId = flagged, token = world.owner) {
  return api(token).post(`/payments/${paymentId}/refund-capture-problem`, {});
}

function resolve(paymentId = flagged) {
  return api(world.owner).post(`/payments/${paymentId}/resolve-capture-problem`, {
    note: 'Sorted out in the dashboard',
  });
}

// Everything but the payment row, which a processed refund resolves, and the audit log.
async function ledgers() {
  const { invoices, leases, deposits, depositRows, creditRows, counters } = await moneyRows();
  return { invoices, leases, deposits, depositRows, creditRows, counters };
}

describe('POST /payments/:id/refund-capture-problem', () => {
  it('201: sends back what Razorpay captured, with our row`s id as the key; processed, it resolves the problem', async () => {
    const before = await ledgers();
    const res = await refund();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { razorpayRefund } = res.body;
    expect(razorpayRefund).toMatchObject({
      number: null, // no money leaves our books
      state: 'PROCESSED',
      amountPaise: 400_000,
      sourcePaymentId: flagged,
      razorpayRefundId: expect.stringMatching(/^rfnd_/),
      failureReason: null,
      returnedAsCredit: false,
    });
    expect(res.body.warnings).toEqual([]);
    expect(res.body.payment).toMatchObject({
      id: flagged,
      status: 'FAILED',
      captureProblem: expect.stringContaining('₹4,000'),
      captureResolvedAt: NOW,
      captureResolutionNote: `Refunded through Razorpay (${razorpayRefund.razorpayRefundId}).`,
      refundablePaise: null,
      captureRefund: {
        id: razorpayRefund.id,
        state: 'PROCESSED',
        amountPaise: 400_000, // what came back, not the ₹5,000 that was ordered
        razorpayRefundId: razorpayRefund.razorpayRefundId,
        failureReason: null,
        returnedAsCredit: false,
      },
      allowedActions: [],
    });
    expect(fakeRazorpay.refundRequests).toEqual([razorpayRefund.id]);
    expect(fakeRazorpay.refunds).toMatchObject([
      { paymentId: payId, amountPaise: 400_000, ourRefundId: razorpayRefund.id },
    ]);
    expect(await ledgers()).toEqual(before);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'RAZORPAY_REFUND_REQUESTED' },
    });
    expect(audit).toMatchObject({ entityType: 'PAYMENT', entityId: flagged });
    expect(audit.after).toMatchObject({
      razorpayRefundRowId: razorpayRefund.id,
      amountPaise: 400_000,
    });
  });

  it('pending: no second refund and no resolving until Razorpay finishes', async () => {
    fakeRazorpay.answerRefunds('pending');
    const res = await refund();
    expect(res.status).toBe(201);
    expect(res.body.razorpayRefund.state).toBe('PENDING');
    expect(res.body.payment).toMatchObject({ captureResolvedAt: null, allowedActions: [] });

    const again = await refund();
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'REFUND_IN_PROGRESS',
      message:
        "This payment's money is already on its way back through Razorpay. Check that refund, or wait: Razorpay takes up to 5 working days.",
    });
    const resolved = await resolve();
    expect(resolved.status).toBe(409);
    expect(resolved.body.error).toEqual({
      code: 'REFUND_IN_PROGRESS',
      message:
        '₹4,000 of this is on its way back through Razorpay. Wait for it, or check it: processed, it resolves this problem itself.',
    });
    expect(fakeRazorpay.refundRequests).toHaveLength(1);

    await finish(res.body.razorpayRefund.id, {
      status: 'processed',
      razorpayRefundId: res.body.razorpayRefund.razorpayRefundId,
    });
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
    expect(row.captureResolvedAt).not.toBeNull();
  });

  it('refused: still 201, the problem stays open, and both ways out are offered again', async () => {
    fakeRazorpay.answerRefunds({ refuse: REASON });
    const res = await refund();
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([
      {
        code: 'RAZORPAY_REFUSED',
        message: `Razorpay refused the refund of this capture problem (₹4,000): ${REASON} The capture problem stays open.`,
      },
    ]);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'FAILED', failureReason: REASON });
    expect(res.body.payment).toMatchObject({
      captureResolvedAt: null,
      allowedActions: ['RESOLVE_CAPTURE_PROBLEM', 'REFUND_CAPTURE_PROBLEM'],
    });
    const retry = await refund(); // a failed one doesn't count against the payment
    expect(retry.status).toBe(201);
    expect(retry.body.razorpayRefund.state).toBe('PROCESSED');
  });

  it('GET /payments and the invoice say where the refund stands, with the id to check it by', async () => {
    const listed = async () => {
      const { items } = (await api(world.owner).get('/payments?captureProblem=true')).body;
      return items[0].captureRefund;
    };
    expect(await listed()).toBeNull(); // flagged, no refund asked for

    fakeRazorpay.answerRefunds({ refuse: REASON });
    const refused = (await refund()).body.razorpayRefund;
    expect(await listed()).toMatchObject({
      id: refused.id,
      state: 'FAILED',
      failureReason: REASON,
    });

    // The latest one, also when both were asked for in the same instant (the clock stands still).
    fakeRazorpay.answerRefunds('pending');
    const pending = (await refund()).body.razorpayRefund;
    expect(await listed()).toMatchObject({
      id: pending.id,
      state: 'PENDING',
      amountPaise: 400_000,
    });
    const { invoice } = (await api(world.owner).get(`/invoices/${invoiceId}`)).body;
    expect(invoice.payments[0].captureRefund.id).toBe(pending.id);
    const checked = await api(world.owner).post(`/razorpay-refunds/${pending.id}/check`, {});
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);
  });

  it('no answer: 201, REQUESTED, and the poll sends it with the same key', async () => {
    fakeRazorpay.answerRefunds(new GatewayError());
    const res = await refund();
    expect(res.status).toBe(201);
    expect(res.body.warnings).toEqual([
      {
        code: 'RAZORPAY_NO_ANSWER',
        message:
          "The refund of this capture problem is recorded, but Razorpay didn't answer. The app asks again within 15 minutes; you can also check it.",
      },
    ]);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'REQUESTED', razorpayRefundId: null });
    expect(res.body.payment.allowedActions).toEqual([]);
  });

  it('409 RECORDED_BY_HAND when a payment holds the id as a whole word; a longer id is another payment', async () => {
    const byHand = await recordCash(world.owner, invoiceId, world.priya, 400_000);
    const { receiptNumber } = await prisma.payment.update({
      where: { id: byHand },
      data: { reference: `Razorpay ${payId}, by hand` },
    });
    const before = await moneyRows();
    const res = await refund();
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'RECORDED_BY_HAND',
      message: `${receiptNumber} records this money by hand. Reverse that first if it was a mistake, or resolve this problem.`,
    });
    expect(await moneyRows()).toEqual(before);
    expect(await prisma.razorpayRefund.count()).toBe(0);
    expect(fakeRazorpay.refundRequests).toEqual([]);

    await prisma.payment.update({ where: { id: byHand }, data: { reference: `${payId}X` } });
    expect((await refund()).status).toBe(201);
  });

  it('409 once resolved, or with no problem at all; 404 for an unknown payment', async () => {
    expect((await resolve()).status).toBe(200);
    const resolved = await refund();
    expect(resolved.status).toBe(409);
    expect(resolved.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This capture problem was resolved on 2026-12-20, so it has been dealt with.',
    });
    const cash = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    expect((await refund(cash)).body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This payment has no capture problem to refund.',
    });
    expect((await refund('0190a1b2-0000-7000-8000-000000000000')).status).toBe(404);
    expect(fakeRazorpay.refundRequests).toEqual([]);
  });

  it('asks Razorpay which payment it captured: none left → 409; Razorpay down → 502, nothing written', async () => {
    const before = await moneyRows();
    fakeRazorpay.failNext();
    const down = await refund();
    expect(down.status).toBe(502);
    expect(down.body.error.code).toBe('GATEWAY_ERROR');
    expect(await moneyRows()).toEqual(before);
    expect(await prisma.razorpayRefund.count()).toBe(0);

    // Refunded in the dashboard meanwhile: Razorpay no longer reports it captured.
    const { razorpayOrderId } = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
    fakeRazorpay.reset();
    fakeRazorpay.addOrder(razorpayOrderId!, 500_000);
    fakeRazorpay.addPayment(razorpayOrderId!, {
      id: payId,
      amountPaise: 400_000,
      status: 'refunded',
    });
    const gone = await refund();
    expect(gone.status).toBe(409);
    expect(gone.body.error.message).toBe(
      'Razorpay holds no captured payment for this order any more: it may have been refunded in its dashboard. Look there, then resolve the problem.',
    );
    expect(await prisma.razorpayRefund.count()).toBe(0);
  });

  it('the Owner`s only: a tenant gets 403, and the portal has no such route', async () => {
    const token = await tokenOf(world.priya);
    expect((await refund(flagged, token)).status).toBe(403);
    expect((await mePost(token, `/payments/${flagged}/refund-capture-problem`, {})).status).toBe(
      404,
    );
    expect(await prisma.razorpayRefund.count()).toBe(0);
  });
});
