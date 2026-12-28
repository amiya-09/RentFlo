import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi, type Reply } from '@/test/mockApi';
import {
  MY_INVOICE_ID,
  MY_PAYMENT_ID,
  myInvoiceDetail,
  myPaymentListItem,
} from '@/test/portalFixtures';
import { refusal } from '@/test/replies';
import { LOOK_EVERY_MS, confirmPayment, type ConfirmStage } from './confirmPayment';

const VERIFY = `POST /api/v1/me/payments/${MY_PAYMENT_ID}/verify`;
const LOOK = `GET /api/v1/me/payments/${MY_PAYMENT_ID}`;

const verified = (
  outcome: string,
  overrides: Parameters<typeof myPaymentListItem>[0] = {},
): Reply => ({
  body: { outcome, payment: myPaymentListItem(overrides), invoice: myInvoiceDetail() },
});
const looked = (overrides: Parameters<typeof myPaymentListItem>[0]): Reply => ({
  body: { payment: myPaymentListItem(overrides) },
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function start(routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi(routes);
  const stages: ConfirmStage[] = [];
  const controller = new AbortController();
  const end = confirmPayment(
    {
      paymentId: MY_PAYMENT_ID,
      invoiceId: MY_INVOICE_ID,
      invoiceNumber: 'INV-2026-000012',
      amountPaise: 1_500_000,
      proof: { razorpayPaymentId: 'pay_1', razorpaySignature: 'sig' },
    },
    (stage) => stages.push(stage),
    controller.signal,
  );
  end.catch(() => undefined); // looked at by the test, perhaps later
  return { api, stages, controller, end };
}

describe('confirmPayment', () => {
  it('sends the proof once when the answer is clear', async () => {
    const { api, end } = start({ [VERIFY]: verified('PAID') });
    expect(await end).toMatchObject({
      kind: 'PAID',
      payment: { receiptNumber: 'RCT-2026-000007' },
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.body).toEqual({ razorpayPaymentId: 'pay_1', razorpaySignature: 'sig' });
  });

  it('gives a check by the Owner as it is', async () => {
    const { end } = start({ [VERIFY]: verified('NEEDS_CHECK') });
    expect(await end).toEqual({ kind: 'NEEDS_CHECK' });
  });

  it.each([
    ['no answer', { networkError: true } as Reply],
    ['a 500', refusal(500, 'INTERNAL')],
    ["an answer that can't tell", refusal(503, 'OUTCOME_UNKNOWN')],
    ['a busy server', refusal(503, 'SERVER_BUSY')],
    ['too many tries', refusal(429, 'RATE_LIMITED')],
  ])('sends the same again by itself after %s', async (_what, first) => {
    const { api, stages, end } = start({ [VERIFY]: [first, verified('PAID')] });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(api.requests).toHaveLength(1);
    expect(stages).toEqual(['UNREACHED']);
    await vi.advanceTimersByTimeAsync(200);
    expect(await end).toMatchObject({ kind: 'PAID' });
    expect(api.requests[1]?.body).toEqual(api.requests[0]?.body);
  });

  it('waits as long as the server says', async () => {
    const { api } = start({
      [VERIFY]: [
        { ...refusal(429, 'RATE_LIMITED'), headers: { 'Retry-After': '40' } },
        verified('PAID'),
      ],
    });
    await vi.advanceTimersByTimeAsync(39_000);
    expect(api.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(api.requests).toHaveLength(2);
  });

  it("doesn't give up", async () => {
    let answers = false;
    const { end } = start({
      [VERIFY]: () => (answers ? verified('PAID') : { networkError: true }),
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    answers = true;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await end).toMatchObject({ kind: 'PAID' });
  });

  it('passes a refusal on in the words of the API', async () => {
    const { api, end } = start({
      [VERIFY]: { status: 400, body: { error: { message: "We couldn't confirm this payment." } } },
    });
    expect(await end).toEqual({ kind: 'REFUSED', text: "We couldn't confirm this payment." });
    expect(api.requests).toHaveLength(1);
  });

  it.each([
    ['arrives', { status: 'SUCCEEDED' }, 'PAID'],
    ["isn't completed", { status: 'FAILED', failureReason: 'Declined' }, 'NOT_COMPLETED'],
    ['needs a check', { status: 'NEEDS_CHECK' }, 'NEEDS_CHECK'],
  ] as const)('looks until the payment %s', async (_what, last, kind) => {
    const pending = looked({ status: 'PENDING' });
    const { api, stages, end } = start({
      [VERIFY]: verified('CONFIRMING', { status: 'PENDING' }),
      [LOOK]: [pending, { networkError: true }, pending, looked(last)],
    });
    await vi.advanceTimersByTimeAsync(4 * LOOK_EVERY_MS + 100);
    expect(await end).toMatchObject({ kind });
    expect(stages).toEqual(['CONFIRMING']);
    expect(api.requests).toHaveLength(5);
  });

  it('looks less often after a minute, and goes on', async () => {
    const { api } = start({
      [VERIFY]: verified('CONFIRMING', { status: 'PENDING' }),
      [LOOK]: looked({ status: 'PENDING' }),
    });
    await vi.advanceTimersByTimeAsync(60_500);
    expect(api.requests).toHaveLength(16);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.requests).toHaveLength(19);
  });

  it('stops when it is told to', async () => {
    const { api, controller, end } = start({
      [VERIFY]: verified('CONFIRMING', { status: 'PENDING' }),
      [LOOK]: looked({ status: 'PENDING' }),
    });
    await vi.advanceTimersByTimeAsync(LOOK_EVERY_MS + 100);
    controller.abort();
    await expect(end).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.requests).toHaveLength(2);
  });
});
