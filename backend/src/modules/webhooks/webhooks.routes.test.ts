import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { fail, moneyRows, payIdOf } from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { entityFor, eventRow, messageOf, PERSONAL, post, sign } from '../../test/webhookHelpers.js';
import { distributePayment } from '../payments/payments.distribute.js';

// Piece 32b: POST /webhooks/razorpay through the real app, with real signatures. The races are
// in webhooks.races.test.ts. A ₹15,000 invoice (1,500,000 paise), all of it being paid online.

// Wrapped in vi.fn, so one test can make the work fail halfway.
vi.mock('../payments/payments.distribute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payments/payments.distribute.js')>();
  return { ...actual, distributePayment: vi.fn(actual.distributePayment) };
});

const AMOUNT = 1_500_000;
let owner: string;
let priya: string;
let leaseId: string;
let invoiceId: string;
let paymentId: string;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
  invoiceId = await addInvoice(leaseId, 901, { totalPaise: AMOUNT });
  paymentId = await addPendingPayment(invoiceId, AMOUNT);
});

afterEach(() => {
  vi.mocked(console.error).mockRestore();
});

function logged(): string {
  return vi.mocked(console.error).mock.calls.flat().map(String).join('\n');
}

function payment() {
  return prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
}

async function invoiceState() {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function captured(change = {}): Promise<string> {
  return messageOf('payment.captured', await entityFor(paymentId, change));
}

// Delivers a message and expects the 200 that Razorpay needs; returns what was stored.
async function deliver(body: string, eventId = `evt_${randomUUID()}`) {
  const res = await post(body, { eventId });
  expect([res.status, res.body], JSON.stringify(res.body)).toEqual([200, { received: true }]);
  return eventRow(eventId);
}

describe('who gets in', () => {
  it('refuses a missing, wrong or borrowed signature, and a body changed after signing', async () => {
    const body = await captured();
    const before = await moneyRows();
    const signatures = [
      '',
      'f'.repeat(64),
      sign(body, process.env['RAZORPAY_KEY_SECRET']), // the API key's secret, not the webhook's
      sign(body.replace('"INR"', '"USD"')),
    ];
    for (const signature of signatures) {
      const res = await post(body, { signature });
      expect([res.status, res.body]).toEqual([400, { error: { message: 'Invalid signature' } }]);
    }
    const unsigned = await request(app).post('/api/v1/webhooks/razorpay').send({ event: 'x' });
    const empty = await request(app).post('/api/v1/webhooks/razorpay');
    expect([unsigned.status, empty.status]).toEqual([400, 400]);
    expect(await prisma.webhookEvent.count()).toBe(0);
    expect(await moneyRows()).toEqual(before);
    expect(logged()).toContain('Razorpay webhook refused: invalid signature');
  });

  it('takes 100 KB and not a byte more, whoever signed it', async () => {
    const start = '{"event":"invoice.paid","filler":"';
    const bodyOf = (size: number) => `${start}${'x'.repeat(size - start.length - 2)}"}`;
    const limit = 100 * 1024;
    expect((await post(bodyOf(limit))).status).toBe(200);
    expect((await post(bodyOf(limit + 1))).status).toBe(413);
    expect((await post(bodyOf(limit + 1), { signature: 'wrong' })).status).toBe(413);
    expect(await prisma.webhookEvent.count()).toBe(1);
  });

  it('checks the bytes as they came, so unusual but valid JSON is fine', async () => {
    const body = (await captured()).replaceAll(',"', ' ,\n  "').replace('"INR"', '"\\u0049NR"');
    expect(await deliver(body)).toMatchObject({ acted: true, error: null });
    expect(await invoiceState()).toEqual(['PAID', AMOUNT]);
  });
});

describe('payment.captured and order.paid', () => {
  it.each(['payment.captured', 'order.paid'])('%s pays the invoice, by SYSTEM', async (event) => {
    const createdAt = Math.floor(Date.now() / 1000) - 90;
    const entity = await entityFor(paymentId, { created_at: createdAt });
    expect(await deliver(messageOf(event, entity))).toEqual({
      eventType: event,
      acted: true,
      error: null,
    });
    expect(await payment()).toMatchObject({
      status: 'SUCCEEDED',
      appliedPaise: AMOUNT,
      razorpayPaymentId: payIdOf(paymentId),
      paidAt: new Date(createdAt * 1000),
    });
    expect(await invoiceState()).toEqual(['PAID', AMOUNT]);
    expect(
      await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_SUCCEEDED' } }),
    ).toMatchObject({ actorType: 'SYSTEM', actorUserId: null, ip: null, entityId: paymentId });
    expect(logged()).toBe('');
    await expectLedgerConsistent(leaseId);
  });

  it.each([
    ['payment.captured', 'order.paid'],
    ['order.paid', 'payment.captured'],
  ])('%s, then %s for the same money: paid once', async (first, second) => {
    const entity = await entityFor(paymentId);
    await deliver(messageOf(first, entity));
    const before = await moneyRows();
    expect(await deliver(messageOf(second, entity))).toEqual({
      eventType: second,
      acted: true,
      error: null,
    });
    expect(await moneyRows()).toEqual(before);
    expect(await prisma.webhookEvent.count()).toBe(2);
  });

  it('accepts money that arrives after the payment expired', async () => {
    await fail(paymentId);
    expect(await deliver(await captured())).toMatchObject({ acted: true, error: null });
    expect((await payment()).status).toBe('SUCCEEDED');
    expect(await invoiceState()).toEqual(['PAID', AMOUNT]);
  });

  it('a second Razorpay payment on a paid order isn`t applied, and is reported', async () => {
    await deliver(await captured());
    const before = await moneyRows();
    const row = await deliver(await captured({ id: 'pay_second' }));
    expect(row).toMatchObject({ acted: true, error: expect.stringContaining('pay_second was') });
    expect(row.error).toContain('already paid by another one');
    expect(await moneyRows()).toEqual(before);
    expect(logged()).toContain(row.error);
  });

  it.each(['authorized', 'refunded', 'failed'])(
    'isn`t applied when the payment in it is %s',
    async (status) => {
      const before = await moneyRows();
      const row = await deliver(await captured({ status }));
      expect(row).toMatchObject({
        acted: false,
        error: `It says ${payIdOf(paymentId)} is ${status}, not captured, so nothing was applied.`,
      });
      expect(await moneyRows()).toEqual(before);
      expect(logged()).toContain(row.error);
    },
  );
});

describe('payment.failed', () => {
  const failed = async (error_description: string | null, id = 'pay_try1') =>
    messageOf(
      'payment.failed',
      await entityFor(paymentId, { id, status: 'failed', captured: false, error_description }),
    );

  it('notes the reason and leaves the payment PENDING; the next attempt can pay', async () => {
    const before = await moneyRows();
    expect(await deliver(await failed('Card declined'))).toEqual({
      eventType: 'payment.failed',
      acted: true,
      error: null,
    });
    expect(await payment()).toMatchObject({ status: 'PENDING', failureReason: 'Card declined' });
    expect({ ...(await moneyRows()), payments: [] }).toEqual({ ...before, payments: [] });
    expect(logged()).toBe('');

    expect(await deliver(await captured())).toMatchObject({ acted: true });
    expect(await payment()).toMatchObject({ status: 'SUCCEEDED', failureReason: null });
  });

  // A checkout page once showed two failed tries where only one message was stored
  // (ARCHITECTURE §4.4, "Two failed tries, one message"). This is what would have been here.
  it('two failed tries on one order are two messages, and the later reason is kept', async () => {
    await deliver(await failed('Card declined', 'pay_try1'), 'evt_1');
    await deliver(await failed('UPI timed out', 'pay_try2'), 'evt_2');
    const stored = await prisma.webhookEvent.findMany({ orderBy: { id: 'asc' } });
    expect(stored.map(({ eventId, error }) => [eventId, error])).toEqual([
      ['evt_1', null],
      ['evt_2', null],
    ]);
    expect(stored.map(({ payload }) => payload)).toMatchObject([
      { payment: { id: 'pay_try1' } },
      { payment: { id: 'pay_try2' } },
    ]);
    expect(await payment()).toMatchObject({ status: 'PENDING', failureReason: 'UPI timed out' });
  });

  it('without a reason keeps the one we have', async () => {
    await deliver(await failed('Card declined'));
    expect(await deliver(await failed(null))).toMatchObject({ acted: true, error: null });
    expect((await payment()).failureReason).toBe('Card declined');
  });

  it('never touches a payment that has finished', async () => {
    await deliver(await captured());
    const paid = await moneyRows();
    expect(await deliver(await failed('Card declined'))).toMatchObject({ acted: true });
    expect(await moneyRows()).toEqual(paid);

    const other = await addPendingPayment(
      await addInvoice(leaseId, 902, { totalPaise: AMOUNT }),
      AMOUNT,
    );
    await fail(other, 'No payment within 30 minutes');
    const entity = await entityFor(other, { status: 'failed', error_description: 'Card declined' });
    await deliver(messageOf('payment.failed', entity));
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: other } });
    expect(row.failureReason).toBe('No payment within 30 minutes');
  });
});

describe('the same event again', () => {
  it('changes nothing at all', async () => {
    const body = await captured();
    await deliver(body, 'evt_1');
    const before = [await moneyRows(), await prisma.webhookEvent.findMany()];
    await deliver(body, 'evt_1');
    expect([await moneyRows(), await prisma.webhookEvent.findMany()]).toEqual(before);
  });

  it('isn`t acted on, even where acting again would do something', async () => {
    const failedWith = async (error_description: string) =>
      messageOf(
        'payment.failed',
        await entityFor(paymentId, { status: 'failed', error_description }),
      );
    const first = await failedWith('Card declined');
    await deliver(first, 'evt_1');
    await deliver(await failedWith('UPI timed out'), 'evt_2');
    await deliver(first, 'evt_1');
    expect((await payment()).failureReason).toBe('UPI timed out');
  });

  it('is recognised by its signature when the event id is missing', async () => {
    const body = await captured();
    for (const eventId of [null, '', null]) {
      expect((await post(body, { eventId })).status).toBe(200);
    }
    expect(await prisma.webhookEvent.findMany({ select: { eventId: true } })).toEqual([
      { eventId: `signature:${sign(body)}` },
    ]);
    expect(await invoiceState()).toEqual(['PAID', AMOUNT]);
  });

  it('is done in full when the first time failed: nothing of that was kept', async () => {
    const body = await captured();
    const before = await moneyRows();
    vi.mocked(distributePayment).mockRejectedValueOnce(new Error('the database went away'));
    expect((await post(body, { eventId: 'evt_1' })).status).toBe(500);
    expect(await prisma.webhookEvent.count()).toBe(0);
    expect(await moneyRows()).toEqual(before);

    expect(await deliver(body, 'evt_1')).toMatchObject({ acted: true, error: null });
    expect(await invoiceState()).toEqual(['PAID', AMOUNT]);
    await expectLedgerConsistent(leaseId);
  });
});

describe('what we can`t use is stored, logged and answered 200', () => {
  it.each([
    ['an empty body', '', 'unknown', "It isn't JSON that names an event."],
    ['not JSON', '<html>oops</html>', 'unknown', "It isn't JSON that names an event."],
    ['JSON without an event', '{"hello":"world"}', 'unknown', 'names an event'],
    ['an event that isn`t text', '{"event":{"a":1}}', 'unknown', 'names an event'],
    ['a list', '[1,2]', 'unknown', 'names an event'],
    ['no payment in it', messageOf('payment.captured'), 'payment.captured', "isn't what we expect"],
    ['payload: null', '{"event":"order.paid","payload":null}', 'order.paid', 'what we expect'],
  ])('%s', async (_, body, eventType, error) => {
    const before = await moneyRows();
    const row = await deliver(body);
    expect(row).toEqual({ eventType, acted: false, error: expect.stringContaining(error) });
    expect(await moneyRows()).toEqual(before);
    expect(logged()).toContain(row.error);
  });

  it.each([
    ['a status we don`t know', { status: 'on_hold' }, 'at status'],
    ['an amount as text', { amount: '1500000' }, 'at amount'],
    ['no time', { created_at: undefined }, 'at created_at'],
  ])('a payment with %s: the problem names the field', async (_, change, where) => {
    const before = await moneyRows();
    const row = await deliver(await captured(change));
    expect(row).toMatchObject({ acted: false, error: expect.stringContaining(where) });
    expect(await moneyRows()).toEqual(before);
  });

  it.each([
    ['somebody else`s order', 'order_other', 'No payment of ours has order order_other.'],
    ['no order', null, 'has no order'],
  ])('a payment for %s', async (_, order_id, error) => {
    const before = await moneyRows();
    for (const event of ['payment.captured', 'payment.failed']) {
      const row = await deliver(messageOf(event, await entityFor(paymentId, { order_id })));
      expect(row).toMatchObject({ acted: false, error: expect.stringContaining(error) });
    }
    expect(await moneyRows()).toEqual(before);
  });

  it('an event type we don`t use is stored without an error, and not logged', async () => {
    const before = await moneyRows();
    const body = messageOf('payment.authorized', await entityFor(paymentId));
    expect(await deliver(body)).toEqual({
      eventType: 'payment.authorized',
      acted: false,
      error: null,
    });
    expect(await moneyRows()).toEqual(before);
    expect(logged()).toBe('');
  });
});

describe('what is stored', () => {
  it('the fields that explain it and the names of the rest, never who paid', async () => {
    const entity = await entityFor(paymentId, { error_reason: { vpa: PERSONAL.vpa } });
    await deliver(messageOf('order.paid', entity), 'evt_1');
    await deliver(messageOf('order.paid', { ...entity, status: 'on_hold' }), 'evt_2');
    await deliver(JSON.stringify(PERSONAL), 'evt_3');

    const row = await prisma.webhookEvent.findFirstOrThrow({ where: { eventId: 'evt_1' } });
    expect(row.payload).toEqual({
      message: {
        event: 'order.paid',
        created_at: expect.any(Number),
        keys: ['entity', 'account_id', 'event', 'contains', 'payload', 'created_at'],
      },
      payment: {
        id: payIdOf(paymentId),
        order_id: entity['order_id'],
        status: 'captured',
        captured: true,
        amount: AMOUNT,
        currency: 'INR',
        created_at: entity['created_at'],
        error_code: null,
        error_description: null,
        keys: Object.keys(entity),
      },
      order: {
        id: entity['order_id'],
        status: 'paid',
        receipt: 'r-1',
        keys: ['id', 'status', 'receipt'],
      },
      refund: null,
    });
    const everything = JSON.stringify(await prisma.webhookEvent.findMany()) + logged();
    for (const value of Object.values(PERSONAL)) {
      expect(everything).not.toContain(value);
    }
  });
});

describe('a capture that doesn`t match', () => {
  it('reported again and again it stays unapplied, also once it matches and once recorded by hand', async () => {
    const problem = `Razorpay reports ₹14,000 captured as ${payIdOf(paymentId)}, but this payment is for ₹15,000.`;
    const refused = { acted: true, error: problem };
    const wrong = await entityFor(paymentId, { amount: 1_400_000 });

    // 1. The first report: 200, flagged, nothing applied.
    expect(await deliver(messageOf('payment.captured', wrong), 'evt_1')).toMatchObject(refused);
    expect(await payment()).toMatchObject({ status: 'FAILED', captureProblem: problem });
    expect(await invoiceState()).toEqual(['ISSUED', 0]);
    expect(logged()).toContain(problem);
    const flagged = await moneyRows();
    // 2. The same event again.
    await deliver(messageOf('payment.captured', wrong), 'evt_1');
    expect(await moneyRows()).toEqual(flagged);
    expect(await prisma.webhookEvent.count()).toBe(1);
    // 3. The same capture in the other event.
    expect(await deliver(messageOf('order.paid', wrong), 'evt_2')).toMatchObject(refused);
    // 4. One that does match.
    expect(await deliver(await captured(), 'evt_3')).toMatchObject(refused);
    expect(await moneyRows()).toEqual(flagged);

    // 5. The Owner records what arrived by hand, and it's reported once more.
    const recorded = await api(owner).post(`/invoices/${invoiceId}/payments`, {
      method: 'BANK_TRANSFER',
      amountPaise: 1_400_000,
      paidOn: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      payerTenantId: priya,
      reference: payIdOf(paymentId),
      requestId: randomUUID(),
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    const byHand = await moneyRows();
    expect(await deliver(messageOf('order.paid', wrong), 'evt_4')).toMatchObject(refused);
    expect(await deliver(await captured(), 'evt_5')).toMatchObject(refused);
    expect(await moneyRows()).toEqual(byHand);
    expect(await invoiceState()).toEqual(['PARTIALLY_PAID', 1_400_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('another currency is refused the same way', async () => {
    const row = await deliver(await captured({ currency: 'USD' }));
    expect(row).toMatchObject({ acted: true, error: expect.stringContaining('captured in USD') });
    expect(await payment()).toMatchObject({ status: 'FAILED', captureProblem: row.error });
    expect(await invoiceState()).toEqual(['ISSUED', 0]);
  });
});

// The webhook is mounted before express.json(), so its raw body must stay its own.
it('other routes still read JSON, and refuse broken JSON', async () => {
  const login = (body: string) =>
    request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send(body);

  // The email was read: only the password is missing.
  const parsed = await login('{"email":"priya@example.com"}');
  expect(parsed.status).toBe(400);
  expect(parsed.body.error.details.map((d: { path: string[] }) => d.path)).toEqual([['password']]);

  const broken = await login('{"email":');
  expect(broken.status).toBe(400);
  expect(broken.body.error.details).toBeUndefined(); // refused before any field was looked at
});

it('uses a secret of its own in the tests, never the one in .env', () => {
  expect(env.RAZORPAY_WEBHOOK_SECRET).toBe('test-only-webhook-secret-at-least-32-chars');
});
