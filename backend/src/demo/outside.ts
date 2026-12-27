import { createHmac, randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { MailError } from '../lib/mailError.js';
import { mailer } from '../lib/mailer.js';
import { razorpay, type GatewayPayment } from '../lib/razorpay.js';
import { FakeRazorpay } from '../test/fakeRazorpay.js';

// The outside world, for the demo script only. While it runs, Razorpay is the tests' fake, emails
// go nowhere, and a request to any other computer is refused. So the demo can't move money or
// write to anybody, even with real keys in .env.

// The first email to this address "bounces", so the email log shows a failed one too.
export const BOUNCING = 'kabir.das@example.com';

export interface Outside {
  razorpay: FakeRazorpay;
  restore: () => void;
}

export function replaceOutside(): Outside {
  const fake = new FakeRazorpay();
  const real = {
    fetch: globalThis.fetch,
    razorpay: { ...razorpay },
    mailer: { ...mailer },
  };

  globalThis.fetch = (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname !== '127.0.0.1') {
      throw new Error(`The demo never talks to other computers (${hostname})`);
    }
    return real.fetch(input, init);
  };
  Object.assign(razorpay, {
    createOrder: fake.createOrder.bind(fake),
    fetchOrderPayments: fake.fetchOrderPayments.bind(fake),
    refundPayment: fake.refundPayment.bind(fake),
    fetchPaymentRefunds: fake.fetchPaymentRefunds.bind(fake),
  } satisfies typeof razorpay);

  let bounced = false;
  let sent = 0;
  Object.assign(mailer, {
    sendInvite: async () => {},
    send: async ({ to }) => {
      if (to === BOUNCING && !bounced) {
        bounced = true;
        throw new MailError('REFUSED', 'Demo: the mailbox is full');
      }
      sent += 1;
      return { providerMessageId: `demo-${sent}` };
    },
  } satisfies typeof mailer);

  return {
    razorpay: fake,
    restore() {
      globalThis.fetch = real.fetch;
      Object.assign(razorpay, real.razorpay);
      Object.assign(mailer, real.mailer);
    },
  };
}

// ── Razorpay's messages to us, signed as the real ones are ──

export type RazorpayMessage =
  | { event: 'payment.captured' | 'payment.failed'; payment: GatewayPayment }
  | { event: 'refund.created'; refund: { paymentId: string; amountPaise: number } };

function payloadOf(message: RazorpayMessage) {
  if (message.event === 'refund.created') {
    const { paymentId, amountPaise } = message.refund;
    const entity = {
      id: `rfnd_demo${randomUUID().slice(0, 8)}`,
      payment_id: paymentId,
      amount: amountPaise,
      status: 'processed',
      created_at: Math.floor(Date.now() / 1000),
      notes: [],
    };
    return { refund: { entity } };
  }
  const { payment } = message;
  const entity = {
    id: payment.id,
    order_id: payment.orderId,
    status: payment.status,
    amount: payment.amountPaise,
    currency: payment.currency,
    created_at: Math.floor(payment.createdAt.getTime() / 1000),
    error_description: payment.errorDescription,
  };
  return { payment: { entity } };
}

export async function deliverWebhook(baseUrl: string, message: RazorpayMessage): Promise<void> {
  const body = JSON.stringify({
    entity: 'event',
    event: message.event,
    payload: payloadOf(message),
    created_at: Math.floor(Date.now() / 1000),
  });
  const res = await fetch(`${baseUrl}/api/v1/webhooks/razorpay`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Razorpay-Event-Id': `evt_demo_${randomUUID()}`,
      'X-Razorpay-Signature': createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
        .update(body)
        .digest('hex'),
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`Demo: the ${message.event} message got ${res.status}: ${await res.text()}`);
  }
}
