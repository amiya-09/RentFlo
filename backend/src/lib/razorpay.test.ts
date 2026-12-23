import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../middleware/errorHandler.js';
import { AppError, GatewayBusyError, GatewayError } from './AppError.js';
import { createRazorpayGateway } from './razorpay.js';

// The real client against a small HTTP server on this machine standing in for Razorpay, so
// fetch, the timeout and the login header are the real thing. Nothing here leaves the machine.

const keyId = 'rzp_test_AbC123';
const keySecret = 'very-secret-value';
const TIMEOUT_MS = 100;

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}
let seen: Seen[] = [];
let answer: (res: ServerResponse) => void;

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    answer(res);
  });
});
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => {
  server.close();
  server.closeAllConnections();
});

beforeEach(() => {
  seen = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  answer = (res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

function gateway(change: { baseUrl?: string; timeoutMs?: number } = {}) {
  return createRazorpayGateway({ keyId, keySecret, baseUrl, timeoutMs: 5000, ...change });
}

function logged(): string {
  return vi.mocked(console.error).mock.calls.flat().map(String).join('\n');
}

function warned(): string {
  return vi.mocked(console.warn).mock.calls.flat().map(String).join('\n');
}

// The error a call ends in.
async function errorOf(call: Promise<unknown>): Promise<Error> {
  const result = await call.then(
    () => null,
    (err: unknown) => err,
  );
  expect(result).toBeInstanceOf(Error);
  return result as Error;
}

// A payment as in Razorpay's docs, shortened.
const captured = {
  id: 'pay_N8FVRD1DzYzBh1',
  entity: 'payment',
  amount: 1_500_000,
  currency: 'INR',
  status: 'captured',
  order_id: 'order_N8FRN5zTm5S3wx',
  method: 'upi',
  captured: true,
  vpa: 'priya@okbank',
  email: 'priya@example.com',
  contact: '+919999999999',
  error_code: null,
  error_description: null,
  created_at: 1_701_688_684,
};

describe('createOrder', () => {
  it('asks for an INR order captured automatically, logged in with our keys', async () => {
    reply(200, { id: 'order_1', entity: 'order', amount: 1_500_000, status: 'created' });
    const order = { amountPaise: 1_500_000, receipt: '01a25ea4-fa40-75af-8f4e-d4129ea16ab7' };
    expect(await gateway().createOrder(order)).toEqual({ orderId: 'order_1' });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/orders' });
    expect(seen[0]!.headers['content-type']).toBe('application/json');
    const login = Buffer.from(seen[0]!.headers.authorization!.replace('Basic ', ''), 'base64');
    expect(login.toString()).toBe(`${keyId}:${keySecret}`);
    expect(JSON.parse(seen[0]!.body)).toEqual({
      amount: 1_500_000,
      currency: 'INR',
      receipt: order.receipt,
      payment: {
        capture: 'automatic',
        capture_options: {
          automatic_expiry_period: 7200,
          manual_expiry_period: 7200,
          refund_speed: 'normal',
        },
      },
    });
  });
});

describe('an order Razorpay won`t create', () => {
  const order = { amountPaise: 90_000_000, receipt: 'INV-2026-000001-ab12cd34' };

  it('HTTP 400: PAYMENT_REFUSED for the tenant, Razorpay`s own words for the log', async () => {
    const description = 'Amount exceeds maximum amount allowed.';
    reply(400, { error: { code: 'BAD_REQUEST_ERROR', description } });
    expect(await errorOf(gateway().createOrder(order))).toMatchObject({
      name: 'PaymentRefusedError',
      statusCode: 400,
      code: 'PAYMENT_REFUSED',
      message: 'Razorpay refused this payment. Try a smaller amount or ask the Owner.',
    });
    expect(logged()).toBe(
      `Razorpay couldn't create an order: HTTP 400 BAD_REQUEST_ERROR: ${description}`,
    );
  });

  it('HTTP 401 is our keys, which no other amount would fix: still a plain error', async () => {
    reply(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
    const err = await errorOf(gateway().createOrder(order));
    expect(err).not.toBeInstanceOf(AppError);
    expect(err.message).toContain('HTTP 401 BAD_REQUEST_ERROR: Authentication failed');
  });
});

describe('fetchOrderPayments', () => {
  it('lists every attempt, without the payer`s email, phone or UPI id', async () => {
    const declined = {
      ...captured,
      id: 'pay_declined',
      status: 'failed',
      error_description: 'Your card was declined',
    };
    reply(200, { entity: 'collection', count: 2, items: [captured, declined] });

    const ours = {
      id: 'pay_N8FVRD1DzYzBh1',
      orderId: 'order_N8FRN5zTm5S3wx',
      status: 'captured',
      amountPaise: 1_500_000,
      currency: 'INR',
      createdAt: new Date('2023-12-04T11:18:04.000Z'),
      errorDescription: null,
    };
    expect(await gateway().fetchOrderPayments('order_N8FRN5zTm5S3wx')).toEqual([
      ours,
      { ...ours, id: 'pay_declined', status: 'failed', errorDescription: 'Your card was declined' },
    ]);
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: '/v1/orders/order_N8FRN5zTm5S3wx/payments?count=100',
      body: '',
    });
  });

  it('is empty when nobody has tried to pay yet', async () => {
    reply(200, { entity: 'collection', count: 0, items: [] });
    expect(await gateway().fetchOrderPayments('order_1')).toEqual([]);
  });
});

describe('when Razorpay doesn`t answer properly', () => {
  const fetchIt = (change = {}) => errorOf(gateway(change).fetchOrderPayments('order_1'));

  it.each<[string, (res: ServerResponse) => void]>([
    ['never answers', () => {}],
    [
      'stops halfway through the body',
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"items": [');
      },
    ],
  ])('%s: GATEWAY_ERROR after the timeout', async (_, behaviour) => {
    answer = behaviour;
    expect(await fetchIt({ timeoutMs: TIMEOUT_MS })).toBeInstanceOf(GatewayError);
    expect(logged()).toBe(
      "Razorpay couldn't list the payments of order_1: no full answer within 100 ms",
    );
  });

  it('can`t be reached: GATEWAY_ERROR, and the log says why', async () => {
    // Port 1 on this machine: nothing listens there.
    expect(await fetchIt({ baseUrl: 'http://127.0.0.1:1/v1' })).toBeInstanceOf(GatewayError);
    expect(logged()).toContain("couldn't list the payments of order_1: fetch failed: ");
  });

  it.each([
    [500, { error: { code: 'SERVER_ERROR', description: 'Please try again shortly.' } }],
    [503, '<html>Service Unavailable</html>'],
  ])('HTTP %i: GATEWAY_ERROR', async (status, body) => {
    reply(status, body);
    const err = await fetchIt();
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).not.toBeInstanceOf(GatewayBusyError);
    expect(err).toMatchObject({
      statusCode: 502,
      code: 'GATEWAY_ERROR',
      message: "Razorpay didn't answer. Try again in a minute.",
    });
    expect(logged()).toContain(`HTTP ${status}`);
    if (typeof body !== 'string') {
      expect(logged()).toContain(`${body.error.code}: ${body.error.description}`);
    }
  });

  // Piece 38d: Razorpay is there, and asks us to slow down.
  const tooMany = { error: { code: 'BAD_REQUEST_ERROR', description: 'Too many requests' } };

  it.each([
    ['30', 30],
    [' 120 ', 120],
    [undefined, 60],
    ['Wed, 23 Dec 2026 10:00:00 GMT', 60], // the date form isn't read
    ['soon', 60],
  ])(
    'HTTP 429 with Retry-After %j: GATEWAY_BUSY, wait %i s, logged as a warning',
    async (header, seconds) => {
      reply(429, tooMany, header === undefined ? {} : { 'Retry-After': header });
      const err = await fetchIt();
      expect(err).toBeInstanceOf(GatewayBusyError);
      expect(err).toBeInstanceOf(GatewayError); // so every "no clear answer" path still holds
      expect(err).toMatchObject({
        statusCode: 503,
        code: 'GATEWAY_BUSY',
        retryAfterSeconds: seconds,
        message:
          'Razorpay is getting too many requests from us right now. Nothing changed. Try again in a minute.',
      });
      expect(warned()).toBe(
        `Razorpay is rate-limiting us: couldn't list the payments of order_1 (HTTP 429 BAD_REQUEST_ERROR: Too many requests). Retry after ${seconds} s.`,
      );
      expect(logged()).toBe('');
    },
  );

  it('HTTP 429 reaches the client as 503 with Retry-After', async () => {
    const app = express();
    app.get('/', async (_req, res) => {
      res.json(await gateway().fetchOrderPayments('order_1'));
    });
    app.use(errorHandler);
    reply(429, tooMany, { 'Retry-After': '45' });
    const res = await request(app).get('/');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('45');
    expect(res.body.error.code).toBe('GATEWAY_BUSY');
  });

  it.each([
    [400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided is wrong' } }],
    [401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }],
    [404, 'not found'],
  ])('HTTP %i is our mistake: a plain error that says what it said', async (status, body) => {
    reply(status, body);
    const err = await fetchIt();
    expect(err.name).toBe('Error');
    const said = typeof body === 'string' ? '' : ` BAD_REQUEST_ERROR: ${body.error.description}`;
    expect(err.message).toBe(
      `Razorpay couldn't list the payments of order_1: HTTP ${status}${said}`,
    );
  });

  it.each([
    ['not JSON', '<html>'],
    ['another shape', { payments: [] }],
    ['a status we don`t know', { items: [{ ...captured, status: 'on_hold' }] }],
  ])('a 200 that is %s: a plain error, not a validation error', async (_, body) => {
    reply(200, body);
    const err = await fetchIt();
    expect(err.name).toBe('Error');
    expect(err.message).toContain("isn't what we expect");
  });

  it('reaches the client as 502, or 500, never as the client`s own mistake', async () => {
    const app = express();
    app.get('/', async (_req, res) => {
      res.json(await gateway().fetchOrderPayments('order_1'));
    });
    app.use(errorHandler);

    reply(503, '');
    const down = await request(app).get('/');
    expect([down.status, down.body]).toEqual([
      502,
      {
        error: { message: "Razorpay didn't answer. Try again in a minute.", code: 'GATEWAY_ERROR' },
      },
    ]);
    reply(200, { unexpected: true });
    expect((await request(app).get('/')).status).toBe(500);
    reply(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
    expect((await request(app).get('/')).status).toBe(500);
  });

  it('never shows our secret, in a log or an error', async () => {
    const encoded = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const said: string[] = [];
    for (const [status, body] of [
      [401, { error: {} }],
      [500, ''],
      [429, ''],
      [200, 'x'],
    ] as const) {
      reply(status, body);
      const err = await fetchIt();
      said.push(err.message, err.stack ?? '');
    }
    said.push((await fetchIt({ baseUrl: 'http://127.0.0.1:1/v1' })).message, logged(), warned());
    for (const secret of [keySecret, encoded]) {
      expect(said.join('\n')).not.toContain(secret);
    }
  });
});

// A refund as in Razorpay's docs, shortened.
const refund = {
  id: 'rfnd_FP8QHiV938haTz',
  entity: 'refund',
  amount: 500_000,
  currency: 'INR',
  payment_id: 'pay_N8FVRD1DzYzBh1',
  notes: { rentflo_refund_id: '01a25ea4-fa40-75af-8f4e-d4129ea16ab7' },
  status: 'processed',
  speed_processed: 'normal',
  created_at: 1_701_688_684,
};
const ourRefund = {
  id: 'rfnd_FP8QHiV938haTz',
  paymentId: 'pay_N8FVRD1DzYzBh1',
  amountPaise: 500_000,
  status: 'processed',
  ourRefundId: '01a25ea4-fa40-75af-8f4e-d4129ea16ab7',
  createdAt: new Date('2023-12-04T11:18:04.000Z'),
};

describe('refundPayment', () => {
  const ask = {
    razorpayPaymentId: 'pay_N8FVRD1DzYzBh1',
    amountPaise: 500_000,
    idempotencyKey: '01a25ea4-fa40-75af-8f4e-d4129ea16ab7',
  };
  const refundIt = () => gateway().refundPayment(ask);

  it('asks for a normal refund with our row`s id as the idempotency key and in its notes', async () => {
    reply(200, refund);
    expect(await refundIt()).toEqual({ outcome: 'ACCEPTED', refund: ourRefund });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/payments/pay_N8FVRD1DzYzBh1/refund',
    });
    expect(seen[0]!.headers['x-refund-idempotency']).toBe(ask.idempotencyKey);
    expect(seen[0]!.headers.authorization).toMatch(/^Basic /); // the key doesn't replace the login
    expect(JSON.parse(seen[0]!.body)).toEqual({
      amount: 500_000,
      speed: 'normal',
      notes: { rentflo_refund_id: ask.idempotencyKey },
    });
  });

  it('pending is an answer too; notes as [] or missing mean the refund isn`t ours', async () => {
    reply(200, { ...refund, status: 'pending', notes: [] });
    expect(await refundIt()).toEqual({
      outcome: 'ACCEPTED',
      refund: { ...ourRefund, status: 'pending', ourRefundId: null },
    });
    reply(200, { ...refund, notes: undefined }); // JSON.stringify leaves the key out
    expect(await refundIt()).toMatchObject({ refund: { ourRefundId: null } });
  });

  it('HTTP 400: REFUSED with Razorpay`s own words, and logged', async () => {
    const description =
      'Your account does not have enough balance to carry out the refund operation.';
    reply(400, { error: { code: 'BAD_REQUEST_ERROR', description } });
    expect(await refundIt()).toEqual({ outcome: 'REFUSED', reason: description });
    expect(logged()).toBe(
      `Razorpay couldn't refund pay_N8FVRD1DzYzBh1: HTTP 400 BAD_REQUEST_ERROR: ${description}`,
    );
    reply(400, 'Bad Request');
    expect(await refundIt()).toEqual({
      outcome: 'REFUSED',
      reason: 'Razorpay refused the refund.',
    });
  });

  it.each([
    [409, { error: { code: 'BAD_REQUEST_ERROR', description: 'Request is being processed' } }],
    [500, { error: { code: 'SERVER_ERROR', description: 'Please try again shortly.' } }],
    [503, ''],
  ])('HTTP %i: no answer, so GATEWAY_ERROR and the poll asks again', async (status, body) => {
    reply(status, body);
    expect(await errorOf(refundIt())).toBeInstanceOf(GatewayError);
    expect(logged()).toContain(`Razorpay couldn't refund pay_N8FVRD1DzYzBh1: HTTP ${status}`);
  });

  it('no answer in time: GATEWAY_ERROR', async () => {
    answer = () => {};
    const err = await errorOf(gateway({ timeoutMs: TIMEOUT_MS }).refundPayment(ask));
    expect(err).toBeInstanceOf(GatewayError);
  });

  it.each([
    [401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }],
    [404, 'not found'],
  ])('HTTP %i is our mistake: a plain error, not a refusal', async (status, body) => {
    reply(status, body);
    const err = await errorOf(refundIt());
    expect(err.name).toBe('Error');
    expect(err.message).toContain(`Razorpay couldn't refund pay_N8FVRD1DzYzBh1: HTTP ${status}`);
  });

  it.each([
    ['another shape', { refund: true }],
    ['a status we don`t know', { ...refund, status: 'reversed' }],
  ])('a 200 that is %s: a plain error', async (_, body) => {
    reply(200, body);
    const err = await errorOf(refundIt());
    expect(err.name).toBe('Error');
    expect(err.message).toContain("isn't what we expect");
  });
});

describe('fetchPaymentRefunds', () => {
  it('lists every refund of one payment, ours or not', async () => {
    const theirs = { ...refund, id: 'rfnd_dashboard', status: 'failed', notes: [] };
    reply(200, { entity: 'collection', count: 2, items: [refund, theirs] });
    expect(await gateway().fetchPaymentRefunds('pay_N8FVRD1DzYzBh1')).toEqual([
      ourRefund,
      { ...ourRefund, id: 'rfnd_dashboard', status: 'failed', ourRefundId: null },
    ]);
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: '/v1/payments/pay_N8FVRD1DzYzBh1/refunds?count=100',
      body: '',
    });
    expect(seen[0]!.headers['x-refund-idempotency']).toBeUndefined();
  });

  it('no answer: GATEWAY_ERROR', async () => {
    reply(502, '');
    expect(await errorOf(gateway().fetchPaymentRefunds('pay_1'))).toBeInstanceOf(GatewayError);
  });
});
