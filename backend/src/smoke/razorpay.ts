import { createHmac, randomUUID } from 'node:crypto';

// Razorpay for the smoke runs, as far as it goes: its API, answered from memory (outside.ts), and
// the messages and signatures it would send (group J pays through it).

const SECRET = 'smoke-not-a-secret';
export const RAZORPAY_KEYS = {
  RAZORPAY_KEY_ID: 'rzp_test_smoke',
  RAZORPAY_KEY_SECRET: SECRET,
};

// Orders for these amounts go wrong, so a script can choose what happens without a switch that
// would hit whoever else is paying at the same time.
export const REFUSED_PAISE = 40_100;
export const DOWN_PAISE = 40_200;

interface Attempt {
  id: string;
  order_id: string;
  status: 'authorized' | 'captured' | 'failed';
  amount: number;
  currency: 'INR';
  created_at: number;
  error_description: string | null;
}

export function fakeRazorpay() {
  const orders = new Map<string, { amount: number; attempts: Attempt[]; down: boolean }>();
  const seconds = () => Math.floor(Date.now() / 1000);

  const order = (id: string) => {
    const found = orders.get(id);
    if (found === undefined) throw new Error(`The fake Razorpay knows no order ${id}`);
    return found;
  };

  return {
    orders,

    answer(method: string, path: string, body: string): { status: number; body: object } | null {
      if (method === 'POST' && path === '/v1/orders') {
        const { amount } = JSON.parse(body) as { amount: number };
        if (amount === REFUSED_PAISE) {
          const error = { code: 'BAD_REQUEST_ERROR', description: 'Order amount not allowed' };
          return { status: 400, body: { error } };
        }
        if (amount === DOWN_PAISE) return { status: 502, body: {} };
        const id = `order_${randomUUID()}`;
        orders.set(id, { amount, attempts: [], down: false });
        return { status: 200, body: { id } };
      }
      const asked = /^\/v1\/orders\/([^/]+)\/payments\?/.exec(path)?.[1];
      if (method === 'GET' && asked !== undefined) {
        const found = orders.get(decodeURIComponent(asked));
        if (found?.down === true) return { status: 502, body: {} };
        // One it never made was made while the demo data was written: nobody has paid it.
        return { status: 200, body: { items: found?.attempts ?? [] } };
      }
      return null;
    },

    // Somebody tries to pay an order, in the window. Captured, and the whole of it, unless said.
    attempt(orderId: string, how: { status?: Attempt['status']; amount?: number } = {}): Attempt {
      const { amount, attempts } = order(orderId);
      const attempt: Attempt = {
        id: `pay_${randomUUID()}`,
        order_id: orderId,
        status: 'captured',
        amount,
        currency: 'INR',
        created_at: seconds(),
        error_description: null,
        ...how,
      };
      attempts.push(attempt);
      return attempt;
    },

    // From now on it can't say what became of this order.
    lose(orderId: string): void {
      order(orderId).down = true;
    },
  };
}

export type FakeRazorpay = ReturnType<typeof fakeRazorpay>;

// What its window hands the page after a payment, and our server checks.
export const checkoutSignature = (orderId: string, paymentId: string) =>
  createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

// Its message to us that a payment was captured.
export async function deliverCapture(
  baseUrl: string,
  webhookSecret: string,
  attempt: Attempt,
): Promise<void> {
  attempt.status = 'captured';
  const body = JSON.stringify({
    entity: 'event',
    event: 'payment.captured',
    payload: { payment: { entity: attempt } },
    created_at: Math.floor(Date.now() / 1000),
  });
  const res = await fetch(`${baseUrl}/api/v1/webhooks/razorpay`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Razorpay-Event-Id': `evt_${randomUUID()}`,
      'X-Razorpay-Signature': createHmac('sha256', webhookSecret).update(body).digest('hex'),
    },
    body,
  });
  if (!res.ok) throw new Error(`The webhook got ${res.status}: ${await res.text()}`);
}
