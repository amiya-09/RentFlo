import { z } from 'zod';
import { razorpayEnv } from '../config/razorpayEnv.js';
import {
  GatewayBusyError,
  GatewayError,
  GatewayPausedError,
  PaymentRefusedError,
} from './AppError.js';
import { BreakerOpenError, createCircuitBreaker, type CircuitBreaker } from './circuitBreaker.js';
import { parseJson } from './json.js';
import { razorpayBreaker } from './razorpayBreaker.js';

// The only file that talks to Razorpay (piece 32a, ARCHITECTURE §5 "The Razorpay client"),
// behind an interface (Strategy pattern, as the Mailer): callers know PaymentGateway, and
// tests swap in a fake (src/test/fakeRazorpay.ts).
//
// Never call it inside a money transaction: a lock would be held for as long as Razorpay takes.

export interface GatewayPayment {
  id: string; // pay_…
  orderId: string | null; // null on a payment made without an order, which is never ours
  // authorized: the bank holds the money for us. captured: it's ours.
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  amountPaise: number;
  currency: string;
  // When the tenant started paying. Razorpay gives no time for the capture itself.
  createdAt: Date;
  errorDescription: string | null; // why it failed, for people ("card declined")
}

// A refund as Razorpay reports it (piece 38). Refunds are paid from our Razorpay balance, not
// from the payment itself.
export interface GatewayRefund {
  id: string; // rfnd_…
  paymentId: string; // the pay_… it went back through
  amountPaise: number;
  // pending: Razorpay is sending it (up to 5 working days). processed: sent. failed: it wasn't,
  // and the money stays in our balance.
  status: 'pending' | 'processed' | 'failed';
  ourRefundId: string | null; // the RazorpayRefund id we put in its notes; null if not ours
  createdAt: Date;
}

// What Razorpay said to "refund this". A refusal is an answer, not an error: our books have
// already recorded the refund, and the caller undoes it. No answer at all throws GatewayError.
// `reason` is Razorpay's own words.
export type RefundAnswer =
  { outcome: 'ACCEPTED'; refund: GatewayRefund } | { outcome: 'REFUSED'; reason: string };

export interface PaymentGateway {
  // `receipt` is our own reference, shown in the Razorpay dashboard. At most 40 characters, and
  // never used before: Razorpay refuses a repeated one. Throws PaymentRefusedError when Razorpay
  // won't take this order.
  createOrder(order: { amountPaise: number; receipt: string }): Promise<{ orderId: string }>;
  // Every attempt at paying one order, failed ones included.
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
  // Send `amountPaise` back through one captured payment. `idempotencyKey` is our
  // RazorpayRefund id: sent again with the same key, Razorpay makes no second refund.
  refundPayment(refund: {
    razorpayPaymentId: string;
    amountPaise: number;
    idempotencyKey: string;
  }): Promise<RefundAnswer>;
  // Every refund of one payment, ours or not.
  fetchPaymentRefunds(razorpayPaymentId: string): Promise<GatewayRefund[]>;
}

// A payment as Razorpay sends it, turned into ours. z.object drops every key not listed, so
// the payer's email, phone and UPI id never enter our code.
export const razorpayPaymentSchema = z
  .object({
    id: z.string().min(1),
    order_id: z.string().nullable(),
    status: z.enum(['created', 'authorized', 'captured', 'refunded', 'failed']),
    amount: z.number().int(), // already paise
    currency: z.string(),
    created_at: z.number().int(), // seconds, where JavaScript dates count milliseconds
    error_description: z.string().nullish(),
  })
  .transform((payment): GatewayPayment => ({
    id: payment.id,
    orderId: payment.order_id,
    status: payment.status,
    amountPaise: payment.amount,
    currency: payment.currency,
    createdAt: new Date(payment.created_at * 1000),
    errorDescription: payment.error_description ?? null,
  }));

// The notes key that names our RazorpayRefund row, so the poll and the webhook can find it.
export const REFUND_NOTE_KEY = 'rentflo_refund_id';

export const razorpayRefundSchema = z
  .object({
    id: z.string().min(1),
    payment_id: z.string().min(1),
    amount: z.number().int(),
    status: z.enum(['pending', 'processed', 'failed']),
    created_at: z.number().int(),
    // An object, or [] when a refund has no notes (Razorpay's own quirk).
    notes: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullish(),
  })
  .transform((refund): GatewayRefund => {
    const ours = Array.isArray(refund.notes) ? undefined : refund.notes?.[REFUND_NOTE_KEY];
    return {
      id: refund.id,
      paymentId: refund.payment_id,
      amountPaise: refund.amount,
      status: refund.status,
      ourRefundId: typeof ours === 'string' ? ours : null,
      createdAt: new Date(refund.created_at * 1000),
    };
  });

const orderSchema = z.object({ id: z.string().min(1) });
const refundListSchema = z.object({ items: z.array(razorpayRefundSchema) });
const paymentListSchema = z.object({ items: z.array(razorpayPaymentSchema) });
const errorSchema = z.object({ error: z.object({ code: z.string(), description: z.string() }) });

// 5 days, Razorpay's maximum: a payment the bank authorised late is still captured.
const CAPTURE_WITHIN_MINUTES = 7200;

// Why fetch gave up, for the log. A network error is "fetch failed", with the real reason
// (ECONNREFUSED, …) in its `cause`.
function whyNoAnswer(err: unknown, timeoutMs: number): string {
  if (!(err instanceof Error)) {
    return 'unknown error';
  }
  if (err.name === 'TimeoutError') {
    return `no full answer within ${timeoutMs} ms`;
  }
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

// How long Razorpay asks us to wait after a 429 (piece 38d). Its docs promise no Retry-After
// header, so this is only used when one comes, and only in its seconds form (the other form is a
// date). Otherwise a minute, as our own message says.
export const DEFAULT_RETRY_AFTER_SECONDS = 60;

function retryAfterOf(header: string | null): number {
  return header !== null && /^\d+$/.test(header.trim())
    ? Number(header.trim())
    : DEFAULT_RETRY_AFTER_SECONDS;
}

// Razorpay said no (a 4xx). Normally our mistake, so it ends as a 500; createOrder below turns
// the one case a tenant can do something about into an answer for them. Not exported: callers
// only ever see AppErrors they can act on, or an Error that is a bug.
class RejectedError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly description: string | null, // Razorpay's own words, when it gave any
  ) {
    super(message);
  }
}

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  baseUrl?: string; // the tests point these two at a local server
  timeoutMs?: number;
  breaker?: CircuitBreaker; // its own, unless said
}

export function createRazorpayGateway({
  keyId,
  keySecret,
  baseUrl = 'https://api.razorpay.com/v1',
  timeoutMs = 10_000,
  breaker = createCircuitBreaker({ service: 'Razorpay', failures: 5, openMs: 30_000 }),
}: RazorpayConfig): PaymentGateway {
  // HTTP Basic auth: "id:secret" in base64, which is an encoding and not encryption. Only
  // https keeps it private.
  const authorization = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  // One request. `what` completes "Razorpay couldn't …" in logs and errors. A body makes it a
  // POST. No retry here: whoever calls knows whether repeating is safe.
  //
  // GatewayError (502) means trying again may help; GatewayBusyError (503, a GatewayError too)
  // means trying again after a while will, and so does its GatewayPausedError, for which nothing
  // was sent (the breaker is open). Anything else is our bug or our config, so it's a
  // plain Error: a 500, which errorHandler logs.
  async function call<S extends z.ZodType>(
    what: string,
    path: string,
    schema: S,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<z.infer<S>> {
    let status: number;
    let text: string;
    let retryAfter: string | null;
    try {
      ({ status, retryAfter, text } = await breaker.run(async () => {
        const res = await fetch(`${baseUrl}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { ...headers, Authorization: authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs), // runs until the whole body has arrived
        });
        return {
          status: res.status,
          retryAfter: res.headers.get('retry-after'),
          text: await res.text(),
        };
      }));
    } catch (err) {
      if (err instanceof BreakerOpenError) {
        throw new GatewayPausedError(err.retryAfterSeconds);
      }
      // Logged here, because errorHandler doesn't log an AppError.
      console.error(`Razorpay couldn't ${what}: ${whyNoAnswer(err, timeoutMs)}`);
      throw new GatewayError();
    }

    const json = parseJson(text);
    if (status < 200 || status > 299) {
      const { data } = errorSchema.safeParse(json);
      const said = data === undefined ? '' : ` ${data.error.code}: ${data.error.description}`;
      const message = `Razorpay couldn't ${what}: HTTP ${status}${said}`;
      // A warning, not an error: Razorpay is there and asking us to slow down.
      if (status === 429) {
        const seconds = retryAfterOf(retryAfter);
        console.warn(
          `Razorpay is rate-limiting us: couldn't ${what} (HTTP 429${said}). Retry after ${seconds} s.`,
        );
        throw new GatewayBusyError(seconds);
      }
      if (status >= 500) {
        console.error(message);
        throw new GatewayError();
      }
      throw new RejectedError(message, status, data?.error.description ?? null);
    }
    // safeParse, not parse: a ZodError that escaped from here would be answered as a 400
    // "Validation failed", as if the tenant had sent something wrong.
    const result = schema.safeParse(json);
    if (!result.success) {
      throw new Error(
        `Razorpay's answer to "${what}" isn't what we expect:\n${z.prettifyError(result.error)}`,
      );
    }
    return result.data;
  }

  return {
    async createOrder({ amountPaise, receipt }) {
      try {
        const order = await call('create an order', '/orders', orderSchema, {
          amount: amountPaise,
          currency: 'INR',
          receipt,
          payment: {
            capture: 'automatic',
            capture_options: {
              automatic_expiry_period: CAPTURE_WITHIN_MINUTES,
              manual_expiry_period: CAPTURE_WITHIN_MINUTES,
              refund_speed: 'normal',
            },
          },
        });
        return { orderId: order.id };
      } catch (err) {
        // 400 is about the order itself. 401 (wrong keys) and the rest stay a 500: no other
        // amount would help.
        if (err instanceof RejectedError && err.status === 400) {
          console.error(err.message); // errorHandler doesn't log an AppError
          throw new PaymentRefusedError();
        }
        throw err;
      }
    },

    async fetchOrderPayments(orderId) {
      // Razorpay's lists hold 10 by default, and an order can have more failed attempts.
      const path = `/orders/${encodeURIComponent(orderId)}/payments?count=100`;
      const list = await call(`list the payments of ${orderId}`, path, paymentListSchema);
      return list.items;
    },

    async refundPayment({ razorpayPaymentId, amountPaise, idempotencyKey }) {
      const what = `refund ${razorpayPaymentId}`;
      try {
        const refund = await call(
          what,
          `/payments/${encodeURIComponent(razorpayPaymentId)}/refund`,
          razorpayRefundSchema,
          { amount: amountPaise, speed: 'normal', notes: { [REFUND_NOTE_KEY]: idempotencyKey } },
          { 'X-Refund-Idempotency': idempotencyKey },
        );
        return { outcome: 'ACCEPTED', refund };
      } catch (err) {
        if (!(err instanceof RejectedError)) {
          throw err;
        }
        // 400: Razorpay won't make this refund (too little balance, too old, a dispute…).
        if (err.status === 400) {
          console.error(err.message); // the caller's answer is an AppError, which isn't logged
          return { outcome: 'REFUSED', reason: err.description ?? 'Razorpay refused the refund.' };
        }
        // 409: a request with this key is still being handled. Unclear, so ask again later.
        if (err.status === 409) {
          console.error(err.message);
          throw new GatewayError();
        }
        throw err; // 401 (wrong keys) and the rest: our bug or our config
      }
    },

    async fetchPaymentRefunds(razorpayPaymentId) {
      // 10 by default, as every Razorpay list.
      const path = `/payments/${encodeURIComponent(razorpayPaymentId)}/refunds?count=100`;
      const list = await call(`list the refunds of ${razorpayPaymentId}`, path, refundListSchema);
      return list.items;
    },
  };
}

export const razorpay: PaymentGateway = createRazorpayGateway({
  keyId: razorpayEnv.RAZORPAY_KEY_ID,
  keySecret: razorpayEnv.RAZORPAY_KEY_SECRET,
  breaker: razorpayBreaker,
});
