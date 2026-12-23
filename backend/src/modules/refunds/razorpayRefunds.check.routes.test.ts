import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayBusyError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { moneyRows } from '../../test/onlinePaymentHelpers.js';
import { tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import {
  captureProblemRefund,
  creditRefund,
  depositRefund,
  finish,
  razorpayRefundOf,
} from '../../test/razorpayRefundHelpers.js';

// Piece 38b: POST /razorpay-refunds/:id/check, the Owner asking Razorpay now. NOW is 12:00 on
// 17 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');
const REASON = 'Your account does not have enough balance to carry out the refund operation.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function check(token: string, refundId: string) {
  return api(token).post(`/razorpay-refunds/${refundId}/check`, {});
}

async function requestedAgo(refundId: string, minutes: number): Promise<void> {
  await prisma.razorpayRefund.update({
    where: { id: refundId },
    data: { requestedAt: new Date(NOW.getTime() - minutes * 60_000) },
  });
}

describe('POST /razorpay-refunds/:id/check', () => {
  it('credit: PENDING, processed now; 200 with the lease, audited as the Owner', async () => {
    const { s, id } = await creditRefund();
    const refund = fakeRazorpay.addRefund({
      paymentId: `pay_${s.sourceId}`,
      amountPaise: 300_000,
      status: 'pending',
      ourRefundId: id,
    });
    await finish(id, { status: 'pending', razorpayRefundId: refund.id });
    fakeRazorpay.setRefund(refund.id, { status: 'processed' });

    const res = await check(s.owner, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['kind', 'lease', 'problem', 'razorpayRefund']);
    expect(res.body).toMatchObject({
      kind: 'CREDIT',
      problem: null,
      razorpayRefund: {
        id,
        number: 'RFD-2026-000002',
        state: 'PROCESSED',
        amountPaise: 300_000,
        sourcePaymentId: s.sourceId,
        razorpayRefundId: refund.id,
        failureReason: null,
        returnedAsCredit: false,
        processedAt: NOW.toISOString(),
        failedAt: null,
      },
      lease: { id: s.leaseId, creditBalancePaise: 0 },
    });
    const audits = await prisma.auditLog.findMany({
      where: { action: 'RAZORPAY_REFUND_PROCESSED' },
    });
    expect(audits).toMatchObject([{ actorType: 'OWNER', entityType: 'LEASE' }]);
    expect(fakeRazorpay.refundRequests).toEqual([]);
  });

  it('deposit: nothing at Razorpay after 2 minutes, sent again and refused: undone, the deposit has it back', async () => {
    const { s, id } = await depositRefund();
    await requestedAgo(id, 3);
    fakeRazorpay.answerRefunds({ refuse: REASON });

    const res = await check(s.owner, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'DEPOSIT',
      problem: null,
      razorpayRefund: { state: 'FAILED', failureReason: REASON, failedAt: NOW.toISOString() },
      deposit: { status: 'IN_SETTLEMENT', balancePaise: DEPOSIT },
    });
    expect(fakeRazorpay.refundRequests).toEqual([id]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a refund younger than 2 minutes: looked up, never sent; still REQUESTED', async () => {
    const { s, id } = await depositRefund();
    await requestedAgo(id, 1);
    const res = await check(s.owner, id);
    expect(res.status).toBe(200);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'REQUESTED', razorpayRefundId: null });
    expect(fakeRazorpay.refundLists).toHaveLength(1);
    expect(fakeRazorpay.refundRequests).toEqual([]);
  });

  it('FAILED is final: answered from what`s stored, Razorpay not asked', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'failed', razorpayRefundId: null, reason: REASON });
    const res = await check(s.owner, id);
    expect(res.status).toBe(200);
    expect(res.body.razorpayRefund).toMatchObject({ state: 'FAILED' });
    expect(fakeRazorpay.refundLists).toEqual([]);
  });

  it('a deposit SETTLED before the refund failed: returnedAsCredit, so the screen can say where it went', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'processed', razorpayRefundId: 'rfnd_R' });
    expect((await s.refund(DEPOSIT - 1_000_000)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    fakeRazorpay.addRefund({
      id: 'rfnd_R',
      paymentId: `pay_${s.sourceId}`,
      amountPaise: 1_000_000,
      status: 'failed',
      ourRefundId: id,
    });

    const res = await check(s.owner, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'DEPOSIT',
      razorpayRefund: { state: 'FAILED', returnedAsCredit: true },
      deposit: { status: 'SETTLED', balancePaise: 0 },
    });
  });

  it('a capture problem, processed: the payment shows it resolved', async () => {
    const { s } = await depositRefund();
    const invoiceId = await addInvoice(s.leaseId, 950, { totalPaise: 500_000 });
    const { paymentId, refundId } = await captureProblemRefund(invoiceId, 500_000);
    await requestedAgo(refundId, 3);

    const res = await check(s.owner, refundId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['kind', 'payment', 'problem', 'razorpayRefund']);
    expect(res.body).toMatchObject({
      kind: 'CAPTURE_PROBLEM',
      razorpayRefund: { number: null, state: 'PROCESSED', sourcePaymentId: paymentId },
      payment: { id: paymentId, status: 'FAILED', captureResolvedAt: NOW.toISOString() },
    });
  });

  it('Razorpay`s answer can`t be true of this refund: 200 with the problem, nothing changed', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_lost' });
    const before = await moneyRows();
    const res = await check(s.owner, id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      problem: `Razorpay lists no refund rfnd_lost of pay_${s.sourceId}.`,
      razorpayRefund: { state: 'PENDING' },
    });
    expect(await moneyRows()).toEqual(before);
  });

  it('Razorpay doesn`t answer: 502 GATEWAY_ERROR, nothing changed', async () => {
    const { s, id } = await depositRefund();
    await requestedAgo(id, 3);
    const before = await moneyRows();
    fakeRazorpay.failNext();
    const res = await check(s.owner, id);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('GATEWAY_ERROR');
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'REQUESTED' });
  });

  it('Razorpay rate-limits us (429): 503 GATEWAY_BUSY with Retry-After, nothing changed', async () => {
    const { s, id } = await depositRefund();
    await requestedAgo(id, 3);
    const before = await moneyRows();
    fakeRazorpay.failNext(new GatewayBusyError(30));
    const res = await check(s.owner, id);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body.error.code).toBe('GATEWAY_BUSY');
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'REQUESTED' });
  });

  it('the Owner only; an unknown or malformed id is a 404', async () => {
    const { s, id } = await depositRefund();
    expect((await check(await tokenOf(s.priya), id)).status).toBe(403);
    expect((await api('').post(`/razorpay-refunds/${id}/check`, {})).status).toBe(401);
    for (const unknown of [randomUUID(), 'nope']) {
      const res = await check(s.owner, unknown);
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Refund not found' });
    }
    expect(fakeRazorpay.refundLists).toEqual([]);
  });
});
