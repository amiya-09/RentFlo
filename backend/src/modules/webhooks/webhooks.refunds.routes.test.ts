import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { REFUND_NOTE_KEY } from '../../lib/razorpay.js';
import { creditOn } from '../../test/depositHelpers.js';
import { expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { moneyRows, payIdOf } from '../../test/onlinePaymentHelpers.js';
import {
  creditRefund,
  depositRefund,
  finish,
  razorpayRefundOf,
} from '../../test/razorpayRefundHelpers.js';
import {
  entityFor,
  eventRow,
  post,
  refundEntity,
  refundMessageOf,
  type RazorpayEntity,
} from '../../test/webhookHelpers.js';
import { NO_REASON_GIVEN } from '../refunds/razorpayRefund.report.js';

// Piece 38b: refund.created, refund.processed and refund.failed through the real app, with real
// signatures. Ours are found by their rfnd_… id or the key in their notes, and finished as the
// poll would; Razorpay's own refunds are ignored; one made in the dashboard is stored with an
// error and logged, never booked.

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function logged(): string {
  return vi.mocked(console.error).mock.calls.flat().map(String).join('\n');
}

async function deliver(body: string, eventId = `evt_${randomUUID()}`) {
  const res = await post(body, { eventId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toEqual({ received: true });
  return eventRow(eventId);
}

const ours = (refundId: string) => ({ notes: { [REFUND_NOTE_KEY]: refundId } });

// A refund event about `sourceId`'s money, with that payment as Razorpay describes it.
async function refundEvent(
  event: string,
  sourceId: string,
  refund: { id: string; amount: number } & RazorpayEntity,
  payment: RazorpayEntity = {},
): Promise<string> {
  const { id, amount, ...change } = refund;
  return refundMessageOf(
    event,
    refundEntity(id, payIdOf(sourceId), amount, change),
    await entityFor(sourceId, payment),
  );
}

describe('our refunds', () => {
  it('refund.processed, found by its rfnd_ id: PROCESSED, by SYSTEM, nothing logged', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_W1' });

    const body = await refundEvent('refund.processed', s.sourceId, {
      id: 'rfnd_W1',
      amount: 1_000_000,
    });
    expect(await deliver(body)).toEqual({
      eventType: 'refund.processed',
      acted: true,
      error: null,
    });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'PROCESSED',
      razorpayRefundId: 'rfnd_W1',
    });
    const audits = await prisma.auditLog.findMany({
      where: { action: 'RAZORPAY_REFUND_PROCESSED' },
    });
    expect(audits).toMatchObject([{ actorType: 'SYSTEM', entityType: 'DEPOSIT' }]);
    expect(logged()).toBe('');
    await expectLedgerConsistent(s.leaseId);
  });

  it('one we never heard back about is found by the key in its notes, then by its id', async () => {
    const { s, id } = await creditRefund();
    const created = await refundEvent('refund.created', s.sourceId, {
      id: 'rfnd_W2',
      amount: 300_000,
      status: 'pending',
      ...ours(id),
    });
    expect(await deliver(created)).toMatchObject({ acted: true, error: null });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'PENDING',
      razorpayRefundId: 'rfnd_W2',
    });

    // Razorpay sends notes as [] when there are none; the id alone finds it now.
    const processed = await refundEvent('refund.processed', s.sourceId, {
      id: 'rfnd_W2',
      amount: 300_000,
    });
    expect(await deliver(processed)).toMatchObject({ acted: true, error: null });
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'PROCESSED' });
    await expectLedgerConsistent(s.leaseId);
  });

  it('refund.failed is undone once: the same event again, or another delivery, changes nothing', async () => {
    const { s, id, ledgerId } = await creditRefund();
    const body = await refundEvent('refund.failed', s.sourceId, {
      id: 'rfnd_W3',
      amount: 300_000,
      status: 'failed',
      ...ours(id),
    });
    expect(await deliver(body, 'evt_failed')).toMatchObject({ acted: true, error: null });
    expect(await razorpayRefundOf(id)).toMatchObject({
      state: 'FAILED',
      razorpayRefundId: 'rfnd_W3',
      failureReason: NO_REASON_GIVEN,
    });
    expect(await creditOn(s.leaseId)).toBe(300_000);
    const reversal = await prisma.creditTransaction.findUniqueOrThrow({
      where: { reversesId: ledgerId },
    });
    expect(reversal.reason).toBe("Razorpay couldn't send it: Razorpay gave no reason.");

    const before = await moneyRows();
    expect(await deliver(body, 'evt_failed')).toMatchObject({ acted: true, error: null });
    expect(await deliver(body)).toMatchObject({ acted: true, error: null });
    expect(await moneyRows()).toEqual(before);
    await expectLedgerConsistent(s.leaseId);
  });

  it('events out of order: a late refund.created doesn`t take a processed refund back', async () => {
    const { s, id } = await depositRefund();
    const refund = { id: 'rfnd_W4', amount: 1_000_000, ...ours(id) };
    await deliver(await refundEvent('refund.processed', s.sourceId, refund));
    const before = await moneyRows();
    const late = await refundEvent('refund.created', s.sourceId, { ...refund, status: 'pending' });
    expect(await deliver(late)).toMatchObject({ acted: true, error: null });
    expect(await moneyRows()).toEqual(before);
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'PROCESSED' });
  });

  it('ours by its key, but another payment, amount or rfnd_ id: stored with the problem, nothing changes', async () => {
    const { s, id } = await depositRefund();
    await finish(id, { status: 'pending', razorpayRefundId: 'rfnd_W5' });
    const before = await moneyRows();
    const cases = [
      [{ id: 'rfnd_X1', amount: 900_000 }, 'as ₹9,000 of pay_'],
      [{ id: 'rfnd_X2', amount: 1_000_000, payment_id: 'pay_other' }, 'of pay_other, but refund'],
      [{ id: 'rfnd_X3', amount: 1_000_000 }, `Razorpay reports rfnd_X3 for refund ${id}`],
    ] as const;
    for (const [refund, problem] of cases) {
      const body = await refundEvent('refund.processed', s.sourceId, { ...refund, ...ours(id) });
      const row = await deliver(body);
      expect(row).toEqual({
        eventType: 'refund.processed',
        acted: true,
        error: expect.stringContaining(problem),
      });
      expect(logged()).toContain(row.error);
    }
    expect(await moneyRows()).toEqual(before);
  });
});

describe('refunds that aren`t ours', () => {
  it('Razorpay`s own refund of a payment it never captured: stored, no error, not logged', async () => {
    const { s } = await depositRefund();
    const before = await moneyRows();
    const body = await refundEvent(
      'refund.processed',
      s.sourceId,
      { id: 'rfnd_auto', amount: 1_700_000 },
      { id: 'pay_second', status: 'refunded', captured: false },
    );
    expect(await deliver(body)).toEqual({
      eventType: 'refund.processed',
      acted: false,
      error: null,
    });
    expect(await moneyRows()).toEqual(before);
    expect(logged()).toBe('');
  });

  it('one made in the dashboard is stored with an error and logged, never booked', async () => {
    const { s } = await depositRefund();
    const before = await moneyRows();
    const refunds = await prisma.razorpayRefund.findMany();
    const keys = [{}, { notes: { [REFUND_NOTE_KEY]: 'not-a-uuid' } }, ours(randomUUID())];
    for (const [i, key] of keys.entries()) {
      const refund = { id: `rfnd_D${i}`, amount: 500_000, ...key };
      const row = await deliver(await refundEvent('refund.processed', s.sourceId, refund));
      const error = `rfnd_D${i} (₹5,000 of ${payIdOf(s.sourceId)}) wasn't made in the app. Record it as a refund by hand.`;
      expect(row).toEqual({ eventType: 'refund.processed', acted: false, error });
      expect(logged()).toContain(error);
    }
    expect(await moneyRows()).toEqual(before);
    expect(await prisma.razorpayRefund.findMany()).toEqual(refunds);
  });

  it('an unreadable refund, or none: stored with the problem, answered 200', async () => {
    const { s } = await depositRefund();
    const before = await moneyRows();
    const asText = await refundEvent('refund.processed', s.sourceId, {
      id: 'rfnd_bad',
      amount: '500000' as unknown as number,
    });
    expect(await deliver(asText)).toMatchObject({
      acted: false,
      error: expect.stringContaining('at amount'),
    });
    const none = JSON.stringify({ event: 'refund.failed', payload: {} });
    expect(await deliver(none)).toMatchObject({
      acted: false,
      error: expect.stringContaining("Its refund isn't what we expect"),
    });
    expect(await moneyRows()).toEqual(before);
  });

  it('refund.speed_changed is stored and ignored', async () => {
    const { s, id } = await depositRefund();
    const body = await refundEvent('refund.speed_changed', s.sourceId, {
      id: 'rfnd_S',
      amount: 1_000_000,
      ...ours(id),
    });
    expect(await deliver(body)).toEqual({
      eventType: 'refund.speed_changed',
      acted: false,
      error: null,
    });
    expect(await razorpayRefundOf(id)).toMatchObject({ state: 'REQUESTED' });
  });
});

describe('what is stored', () => {
  it('the refund`s fields and the names of the rest, never its notes', async () => {
    const { s, id } = await depositRefund();
    const body = await refundEvent('refund.processed', s.sourceId, {
      id: 'rfnd_K',
      amount: 1_000_000,
      notes: { [REFUND_NOTE_KEY]: id, comment: 'Paid back to Priya' },
    });
    await deliver(body, 'evt_K');
    const row = await prisma.webhookEvent.findFirstOrThrow({ where: { eventId: 'evt_K' } });
    expect(row.payload).toMatchObject({
      refund: {
        id: 'rfnd_K',
        payment_id: payIdOf(s.sourceId),
        amount: 1_000_000,
        currency: 'INR',
        status: 'processed',
        speed_processed: 'normal',
        created_at: expect.any(Number),
        keys: expect.arrayContaining(['notes', 'acquirer_data']),
      },
      payment: { id: payIdOf(s.sourceId), captured: true },
      order: null,
    });
    expect(JSON.stringify(row.payload)).not.toContain('Paid back to Priya');
  });
});
