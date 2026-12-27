import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client.js';
import { parseJson } from '../../lib/json.js';
import {
  razorpayPaymentSchema,
  razorpayRefundSchema,
  type GatewayRefund,
} from '../../lib/razorpay.js';
import { isRecord } from '../../lib/validation.js';
import { toCapture, type RazorpayCapture } from '../payments/payments.capture.js';

// What a message from Razorpay says (piece 32b, ARCHITECTURE §4.4). Its signature has been
// checked, so Razorpay did send it, but that doesn't mean we understand it. Nothing here
// throws: a message we can't read is still stored and answered 200, because repeated failures
// make Razorpay switch the webhook off, and with it every later payment.

export type WebhookAction =
  | { kind: 'CAPTURE'; capture: RazorpayCapture }
  // One attempt failed. The tenant can try again on the same order.
  | { kind: 'ATTEMPT_FAILED'; orderId: string; reason: string | null }
  // A refund was made, finished or failed (piece 38b): ours, or one made in the dashboard.
  | { kind: 'REFUND'; refund: GatewayRefund }
  // An event we act on, but not one we can act on. `problem` is for whoever looks into it.
  | { kind: 'UNUSABLE'; problem: string }
  // An event type we have no use for.
  | { kind: 'IGNORED' };

export interface WebhookMessage {
  eventType: string;
  stored: Prisma.InputJsonObject; // what WebhookEvent.payload keeps
  action: WebhookAction;
}

const PAYMENT_FIELDS = [
  'id',
  'order_id',
  'status',
  'captured',
  'amount',
  'currency',
  'created_at',
  'error_code',
  'error_description',
  'error_reason',
];
const ORDER_FIELDS = ['id', 'receipt', 'status', 'amount', 'amount_paid', 'currency', 'created_at'];
// Its notes aren't kept: an object, and anybody can write anything there in the dashboard.
const REFUND_FIELDS = [
  'id',
  'payment_id',
  'amount',
  'currency',
  'status',
  'speed_processed',
  'created_at',
];

// The listed fields of `value`, and the names of all its keys. The rest is dropped: a payment
// has the payer's email, phone and UPI id. The names are enough to see why a message couldn't
// be read (a field renamed or missing), and Razorpay's dashboard has the full message.
function keep(value: unknown, fields: string[]): Prisma.InputJsonObject | null {
  if (!isRecord(value)) {
    return null;
  }
  const kept: Record<string, string | number | boolean | null> = {};
  for (const field of fields) {
    const entry = value[field];
    // Only plain values: an object where we expect text could hold anything.
    if (typeof entry === 'string') {
      kept[field] = entry.slice(0, 500);
    } else if (typeof entry === 'number' || typeof entry === 'boolean' || entry === null) {
      kept[field] = entry;
    }
  }
  return { ...kept, keys: Object.keys(value) };
}

// payload.payment.entity, payload.order.entity or payload.refund.entity; undefined when any
// step is missing.
function entityOf(message: unknown, name: 'payment' | 'order' | 'refund'): unknown {
  const payload = isRecord(message) ? message['payload'] : undefined;
  const wrapper = isRecord(payload) ? payload[name] : undefined;
  return isRecord(wrapper) ? wrapper['entity'] : undefined;
}

// refund.speed_changed is left out: it changes nothing we keep.
const REFUND_EVENTS = ['refund.created', 'refund.processed', 'refund.failed'];

function refundActionOf(refundEntity: unknown, paymentEntity: unknown): WebhookAction {
  // Razorpay's own refund of a payment it never captured: a late authorisation, or a second
  // payment on a paid order (OTHER_CAPTURE). Never ours, since we only refund captured money,
  // and none of our business: that money never reached us. Razorpay's docs name this field
  // as the way to tell.
  if (isRecord(paymentEntity) && paymentEntity['captured'] === false) {
    return { kind: 'IGNORED' };
  }
  const { data: refund, error } = razorpayRefundSchema.safeParse(refundEntity);
  if (refund === undefined) {
    return {
      kind: 'UNUSABLE',
      problem: `Its refund isn't what we expect:\n${z.prettifyError(error)}`,
    };
  }
  return { kind: 'REFUND', refund };
}

function actionOf(eventType: string, entity: unknown): WebhookAction {
  if (!['payment.captured', 'order.paid', 'payment.failed'].includes(eventType)) {
    return { kind: 'IGNORED' };
  }
  const { data: payment, error } = razorpayPaymentSchema.safeParse(entity);
  if (payment === undefined) {
    return {
      kind: 'UNUSABLE',
      problem: `Its payment isn't what we expect:\n${z.prettifyError(error)}`,
    };
  }
  if (payment.orderId === null) {
    return { kind: 'UNUSABLE', problem: `${payment.id} has no order, so it isn't ours.` };
  }
  if (eventType === 'payment.failed') {
    return {
      kind: 'ATTEMPT_FAILED',
      orderId: payment.orderId,
      reason: payment.errorDescription,
    };
  }
  // The event's name says the money is ours, so the payment in it should too. If it doesn't
  // (refunded since, say), the poll asks Razorpay how things stand now.
  if (payment.status !== 'captured') {
    return {
      kind: 'UNUSABLE',
      problem: `It says ${payment.id} is ${payment.status}, not captured, so nothing was applied.`,
    };
  }
  return { kind: 'CAPTURE', capture: toCapture(payment, payment.orderId) };
}

export function readMessage(rawBody: Buffer): WebhookMessage {
  const message = parseJson(rawBody.toString());
  const event = isRecord(message) ? message['event'] : undefined;
  if (typeof event !== 'string' || event === '') {
    return {
      eventType: 'unknown',
      stored: { message: keep(message, []) },
      action: { kind: 'UNUSABLE', problem: "It isn't JSON that names an event." },
    };
  }
  const payment = entityOf(message, 'payment');
  const refund = entityOf(message, 'refund');
  return {
    eventType: event,
    stored: {
      message: keep(message, ['event', 'created_at']),
      payment: keep(payment, PAYMENT_FIELDS),
      order: keep(entityOf(message, 'order'), ORDER_FIELDS),
      refund: keep(refund, REFUND_FIELDS),
    },
    action: REFUND_EVENTS.includes(event)
      ? refundActionOf(refund, payment)
      : actionOf(event, payment),
  };
}
