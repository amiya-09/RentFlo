import { z } from 'zod';
import { razorpayEnv } from '../config/razorpayEnv.js';
import { GatewayError, PaymentRefusedError } from './AppError.js';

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

export interface PaymentGateway {
  // `receipt` is our own reference, shown in the Razorpay dashboard. At most 40 characters, and
  // never used before: Razorpay refuses a repeated one. Throws PaymentRefusedError when Razorpay
  // won't take this order.
  createOrder(order: { amountPaise: number; receipt: string }): Promise<{ orderId: string }>;
  // Every attempt at paying one order, failed ones included.
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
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

const orderSchema = z.object({ id: z.string().min(1) });
const paymentListSchema = z.object({ items: z.array(razorpayPaymentSchema) });
const errorSchema = z.object({ error: z.object({ code: z.string(), description: z.string() }) });

// 5 days, Razorpay's maximum: a payment the bank authorised late is still captured.
const CAPTURE_WITHIN_MINUTES = 7200;

// JSON text → a value of unknown shape, or undefined when it isn't JSON.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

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

// Razorpay said no (a 4xx). Normally our mistake, so it ends as a 500; createOrder below turns
// the one case a tenant can do something about into an answer for them. Not exported: callers
// only ever see AppErrors they can act on, or an Error that is a bug.
class RejectedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  baseUrl?: string; // the tests point these two at a local server
  timeoutMs?: number;
}

export function createRazorpayGateway({
  keyId,
  keySecret,
  baseUrl = 'https://api.razorpay.com/v1',
  timeoutMs = 10_000,
}: RazorpayConfig): PaymentGateway {
  // HTTP Basic auth: "id:secret" in base64, which is an encoding and not encryption. Only
  // https keeps it private.
  const authorization = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  // One request. `what` completes "Razorpay couldn't …" in logs and errors. A body makes it a
  // POST. No retry here: whoever calls knows whether repeating is safe.
  //
  // GatewayError (502) means trying again may help. Anything else is our bug or our config, so
  // it's a plain Error: a 500, which errorHandler logs.
  async function call<S extends z.ZodType>(
    what: string,
    path: string,
    schema: S,
    body?: object,
  ): Promise<z.infer<S>> {
    let status: number;
    let text: string;
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs), // runs until the whole body has arrived
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      // Logged here, because errorHandler doesn't log an AppError.
      console.error(`Razorpay couldn't ${what}: ${whyNoAnswer(err, timeoutMs)}`);
      throw new GatewayError();
    }

    const json = parseJson(text);
    if (status < 200 || status > 299) {
      const { data } = errorSchema.safeParse(json);
      const said = data === undefined ? '' : ` ${data.error.code}: ${data.error.description}`;
      const message = `Razorpay couldn't ${what}: HTTP ${status}${said}`;
      if (status === 429 || status >= 500) {
        console.error(message);
        throw new GatewayError();
      }
      throw new RejectedError(message, status);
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
  };
}

export const razorpay: PaymentGateway = createRazorpayGateway({
  keyId: razorpayEnv.RAZORPAY_KEY_ID,
  keySecret: razorpayEnv.RAZORPAY_KEY_SECRET,
});
