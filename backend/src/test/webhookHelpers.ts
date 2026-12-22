import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../app.js';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { payIdOf } from './onlinePaymentHelpers.js';

// Messages as Razorpay sends them, with a real signature, to the real app.

export type RazorpayEntity = Record<string, unknown>;

// Who paid, as in Razorpay's message. None of it may be stored or logged.
export const PERSONAL = {
  email: 'gaurav.kumar@example.com',
  contact: '+919876543210',
  vpa: 'gaurav.kumar@okbank',
};

// Our payment, captured, as Razorpay describes it, except for `change`.
export async function entityFor(
  paymentId: string,
  change: RazorpayEntity = {},
): Promise<RazorpayEntity> {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  return {
    id: payIdOf(paymentId),
    entity: 'payment',
    amount: payment.amountPaise,
    currency: 'INR',
    status: 'captured',
    order_id: payment.razorpayOrderId,
    method: 'upi',
    captured: true,
    ...PERSONAL,
    error_code: null,
    error_description: null,
    error_reason: null,
    created_at: Math.floor(Date.now() / 1000),
    ...change,
  };
}

export function messageOf(event: string, payment?: RazorpayEntity): string {
  return JSON.stringify({
    entity: 'event',
    account_id: 'acc_test',
    event,
    contains: ['payment'],
    payload: {
      ...(payment === undefined ? {} : { payment: { entity: payment } }),
      ...(event === 'order.paid' && payment !== undefined
        ? { order: { entity: { id: payment['order_id'], status: 'paid', receipt: 'r-1' } } }
        : {}),
    },
    created_at: Math.floor(Date.now() / 1000),
  });
}

export function sign(body: string, secret = env.RAZORPAY_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

// POSTs the exact text. `eventId: null` leaves the header out.
export function post(
  body: string,
  {
    eventId = `evt_${randomUUID()}`,
    signature = sign(body),
  }: {
    eventId?: string | null;
    signature?: string;
  } = {},
) {
  const req = request(app)
    .post('/api/v1/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signature);
  return (eventId === null ? req : req.set('x-razorpay-event-id', eventId)).send(body);
}

// The stored event's outcome, with processedAt as a yes or no.
export async function eventRow(eventId: string) {
  const row = await prisma.webhookEvent.findUniqueOrThrow({
    where: { provider_eventId: { provider: 'RAZORPAY', eventId } },
  });
  return { eventType: row.eventType, acted: row.processedAt !== null, error: row.error };
}

// A refund event (piece 38b): `refund` is payload.refund.entity, `payment` the payment it went
// back through. Leave `payment` out to send a message without one.
export function refundMessageOf(
  event: string,
  refund: RazorpayEntity,
  payment?: RazorpayEntity,
): string {
  return JSON.stringify({
    entity: 'event',
    account_id: 'acc_test',
    event,
    contains: payment === undefined ? ['refund'] : ['refund', 'payment'],
    payload: {
      refund: { entity: refund },
      ...(payment === undefined ? {} : { payment: { entity: payment } }),
    },
    created_at: Math.floor(Date.now() / 1000),
  });
}

// A refund as Razorpay describes it, of `amount` paise through `paymentId` (a pay_…). `notes`
// is [] when Razorpay has none, as it sends them.
export function refundEntity(
  id: string,
  paymentId: string,
  amount: number,
  change: RazorpayEntity = {},
): RazorpayEntity {
  return {
    id,
    entity: 'refund',
    amount,
    currency: 'INR',
    payment_id: paymentId,
    notes: [],
    receipt: null,
    acquirer_data: { arn: null },
    created_at: Math.floor(Date.now() / 1000),
    batch_id: null,
    status: 'processed',
    speed_processed: 'normal',
    speed_requested: 'normal',
    ...change,
  };
}
