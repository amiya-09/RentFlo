import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../../app.js';
import { PaymentRefusedError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { addOnlineOrder, capture, fail, moneyRows } from '../../test/onlinePaymentHelpers.js';
import {
  mePost,
  portalWorld,
  primary,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { CHECKOUT_LIMIT } from './checkoutRateLimit.js';
import { amountProblem } from './payments.checkout.js';

// Piece 35a: a tenant starts paying an invoice online (POST /me/invoices/:id/pay). NOW is 12:00
// on 10 Dec in India. The December rent of flat 101 is ₹31,000; Priya and Arjun share it.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = new Date('2026-12-10T06:30:00.000Z');
const RENT = 3_100_000;

let world: PortalWorld;
let priya: string; // access tokens
let arjun: string;
let invoiceId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  world = await portalWorld();
  priya = await tokenOf(world.priya);
  arjun = await tokenOf(world.arjun);
  invoiceId = await addInvoice(world.home, 901, { totalPaise: RENT });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pay(token: string, amountPaise: unknown, extra: object = {}, id = invoiceId) {
  return mePost(token, `/invoices/${id}/pay`, { amountPaise, ...extra });
}

async function payments(id = invoiceId) {
  return prisma.payment.findMany({ where: { invoiceId: id }, orderBy: { id: 'asc' } });
}

// The refusal as [status, code, message], the message from the field when it's about one.
async function refusal(req: ReturnType<typeof pay>) {
  const { status, body } = await req;
  const [detail] = body.error?.details ?? [];
  if (detail !== undefined) {
    expect(detail.path).toEqual(['amountPaise']);
  }
  return [status, body.error?.code, detail?.message ?? body.error?.message];
}

// ── A new order ──

describe('starting a payment', () => {
  it('creates the order and the reservation, and returns all that Checkout needs', async () => {
    await prisma.appSettings.create({
      data: { businessName: 'Sharma Properties', businessAddress: '12 MG Road' },
    });
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    await prisma.user.update({ where: { id: userId }, data: { phone: '+919876500000' } });
    const before = await moneyRows();

    const res = await pay(priya, 1_500_000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [payment] = await payments();
    const [order] = fakeRazorpay.orders;
    // Exact: a field added by accident fails here.
    expect(res.body).toEqual({
      created: true,
      paymentId: payment!.id,
      orderId: order!.orderId,
      keyId: expect.stringMatching(/^rzp_test_/),
      amountPaise: 1_500_000,
      currency: 'INR',
      businessName: 'Sharma Properties',
      invoiceNumber: 'INV-2026-000901',
      payer: { name: 'Priya Sharma', email: 'priya@example.com', phone: '+919876500000' },
      expiresAt: '2026-12-10T07:00:00.000Z', // 30 minutes
      timeoutSeconds: 1800,
    });
    expect(payment).toMatchObject({
      method: 'RAZORPAY',
      status: 'PENDING',
      amountPaise: 1_500_000,
      appliedPaise: 0,
      paidByTenantId: world.priya,
      razorpayOrderId: order!.orderId,
      receiptNumber: null,
      createdAt: NOW,
    });
    expect(fakeRazorpay.orders).toHaveLength(1);
    expect(order).toMatchObject({ amountPaise: 1_500_000 });
    expect(order!.receipt).toMatch(/^INV-2026-000901-[0-9a-f]{8}$/); // 40 characters at most
    // Nothing else moved: no money, no number, no audit row.
    expect(await moneyRows()).toEqual({ ...before, payments: [payment] });
  });

  it('two part payments of one invoice get different receipts', async () => {
    await pay(priya, 1_000_000);
    await pay(arjun, 1_000_000);
    const receipts = fakeRazorpay.orders.map((order) => order.receipt);
    expect(new Set(receipts).size).toBe(2);
  });

  it('works without a phone number, and before the settings exist', async () => {
    const res = await pay(priya, RENT);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ payer: { phone: null }, businessName: 'RentFlo' });
  });

  it('an ended lease can still pay what it owes', async () => {
    const old = await addInvoice(world.old, 902);
    expect((await pay(arjun, 1_000_000, {}, old)).status).toBe(201);
  });

  it('once it has failed, the same amount starts a new order', async () => {
    const first = await pay(priya, RENT);
    await fail(first.body.paymentId);
    const second = await pay(priya, RENT);
    expect(second.status).toBe(201);
    expect(second.body.orderId).not.toBe(first.body.orderId);
  });

  it('one that has arrived isn`t in the way of the next part', async () => {
    const first = await pay(priya, 1_500_000);
    await capture(first.body.paymentId);
    expect((await pay(priya, 1_600_000)).status).toBe(201);
    await expectLedgerConsistent(world.home);
  });
});

// ── Who and what ──

describe('what can`t be paid', () => {
  it('404 unless the invoice is on a lease of mine that I may see', async () => {
    const draft = await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.priya)]);
    const notFound = [404, 'NOT_FOUND', 'Invoice not found'];
    expect(await refusal(pay(priya, 100, {}, await addInvoice(world.other, 902)))).toEqual(
      notFound,
    );
    expect(await refusal(pay(priya, 100, {}, await addInvoice(world.old, 903)))).toEqual(notFound);
    expect(await refusal(pay(priya, 100, {}, await addInvoice(draft, 904)))).toEqual(notFound);
    expect(await refusal(pay(priya, 100, {}, world.home))).toEqual(notFound);
    expect(await refusal(pay(priya, 100, {}, 'abc'))).toEqual(notFound);
    expect(fakeRazorpay.orders).toEqual([]);
  });

  it('is for tenants: 403 for the Owner, 401 without a token', async () => {
    expect((await pay(world.owner, RENT)).status).toBe(403);
    const res = await request(app).post(`/api/v1/me/invoices/${invoiceId}/pay`).send({});
    expect(res.status).toBe(401);
  });

  it.each([
    ['PAID', 'INV-2026-000902 is already paid.'],
    ['VOID', "INV-2026-000902 is VOID, so it can't be paid any more."],
    ['CLOSED', "INV-2026-000902 is CLOSED, so it can't be paid any more."],
  ] as const)('a %s invoice', async (status, message) => {
    const id = await addInvoice(world.home, 902, {
      status,
      ...(status === 'CLOSED' ? { type: 'DEPOSIT', paidPaise: 400_000 } : {}),
    });
    expect(await refusal(pay(priya, 100, {}, id))).toEqual([409, 'INVALID_STATUS', message]);
  });

  it.each([
    [{ amountPaise: 99 }, 'amountPaise', 'The least you can pay online is ₹1.'],
    [{ amountPaise: -100 }, 'amountPaise', 'The least you can pay online is ₹1.'],
    [{ amountPaise: 100.5 }, 'amountPaise', expect.any(String)],
    [{ amountPaise: '100' }, 'amountPaise', expect.any(String)],
    [{}, 'amountPaise', expect.any(String)],
    [{ amountPaise: 100, confirmNeedsCheck: 'yes' }, 'confirmNeedsCheck', expect.any(String)],
  ])('%j is refused at its field', async (body, field, message) => {
    const res = await mePost(priya, `/invoices/${invoiceId}/pay`, body);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: [field], message }]);
  });

  it('a field it doesn`t know is refused', async () => {
    expect((await pay(priya, 100, { payerTenantId: world.arjun })).status).toBe(400);
  });
});

// ── How much ──

describe('amountProblem', () => {
  const arjunPays = [{ amountPaise: 1_500_000, name: 'Arjun Mehta' }];
  const meeraToo = [...arjunPays, { amountPaise: 50_050, name: 'Meera Nair' }];
  it.each([
    // amount, available, others, problem
    ['all of it', RENT, RENT, [], null],
    ['the least, leaving plenty', 100, RENT, [], null],
    ['all but exactly ₹1', RENT - 100, RENT, [], null],
    ['exactly ₹1 left', 100, 100, [], null],
    ['one paisa too much', RENT + 1, RENT, [], 'You can pay at most ₹31,000 now.'],
    [
      'more than the others leave',
      RENT,
      1_600_000,
      arjunPays,
      'You can pay at most ₹16,000 now: ₹15,000 is being paid by Arjun Mehta.',
    ],
    [
      'two others',
      RENT,
      1_549_950,
      meeraToo,
      'You can pay at most ₹15,499.50 now: ₹15,000 is being paid by Arjun Mehta and ₹500.50 is being paid by Meera Nair.',
    ],
    [
      'nothing left',
      100,
      0,
      arjunPays,
      'Nothing more can be paid on INV-1 right now: ₹15,000 is being paid by Arjun Mehta.',
    ],
    [
      'less than ₹1 left, and nobody paying',
      100,
      99,
      [],
      'Only ₹0.99 is left on INV-1, and the least you can pay online is ₹1. Ask the Owner how to pay it.',
    ],
    [
      'would leave 99 paise',
      RENT - 99,
      RENT,
      [],
      "Pay all ₹31,000, or at most ₹30,999: less than ₹1 can't be paid online later.",
    ],
    [
      'would leave 1 paisa',
      RENT - 1,
      RENT,
      [],
      "Pay all ₹31,000, or at most ₹30,999: less than ₹1 can't be paid online later.",
    ],
    [
      'the only other part is ₹1',
      150,
      200,
      [],
      "Pay all ₹2, or at most ₹1: less than ₹1 can't be paid online later.",
    ],
    [
      'no part is possible at all',
      100,
      150,
      [],
      "Pay all ₹1.50: less than ₹1 can't be paid online later.",
    ],
  ])('%s', (_name, amount, available, others, problem) => {
    expect(amountProblem(amount, available, 'INV-1', others)).toBe(problem);
  });

  it('a roommate`s order counts, at the field, and nothing is created', async () => {
    await pay(arjun, 1_500_000);
    expect(await refusal(pay(priya, 1_600_001))).toEqual([
      400,
      undefined,
      'You can pay at most ₹16,000 now: ₹15,000 is being paid by Arjun Mehta.',
    ]);
    expect(fakeRazorpay.orders).toHaveLength(1);
    expect((await pay(priya, 1_600_000)).status).toBe(201);
    expect(await payments()).toHaveLength(2);
  });

  it('what has been paid counts', async () => {
    await recordCash(world.owner, invoiceId, world.arjun, 3_000_000);
    expect(await refusal(pay(priya, 100_001))).toEqual([
      400,
      undefined,
      'You can pay at most ₹1,000 now.',
    ]);
  });
});

// ── My earlier order on this invoice ──

describe('my earlier order', () => {
  // Priya's, `ageMinutes` old.
  const open = (amountPaise: number, ageMinutes = 5) =>
    addOnlineOrder(invoiceId, amountPaise, { ageMinutes, payer: world.priya });
  const statuses = async () => (await payments()).map((payment) => payment.status);

  it('the same amount gets the same order back, for as long as 10 minutes are left', async () => {
    const { id, orderId } = await open(RENT, 20);
    const created = fakeRazorpay.orders.length;
    const res = await pay(priya, RENT);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      created: false,
      paymentId: id,
      orderId,
      expiresAt: '2026-12-10T06:40:00.000Z',
      timeoutSeconds: 600,
    });
    expect(fakeRazorpay.orders).toHaveLength(created);
    expect(fakeRazorpay.asked).toEqual([orderId]); // paid meanwhile? Razorpay says no
    expect(await statuses()).toEqual(['PENDING']);
  });

  it('with less than 10 minutes left it`s replaced', async () => {
    const { id, orderId } = await open(RENT, 20.1);
    const res = await pay(priya, RENT);
    expect(res.status).toBe(201);
    expect(res.body.orderId).not.toBe(orderId);
    expect(res.body.timeoutSeconds).toBe(1800);
    expect(await statuses()).toEqual(['FAILED', 'PENDING']);
    // Released in the tenant's name: their click did it.
    expect(await prisma.auditLog.findMany({ where: { entityId: id } })).toMatchObject([
      { action: 'PAYMENT_FAILED', actorType: 'TENANT', ip: expect.any(String) },
    ]);
  });

  it('another amount replaces it, although the two together are more than the invoice', async () => {
    await open(1_500_000);
    const res = await pay(priya, RENT);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.amountPaise).toBe(RENT);
    expect(await payments()).toMatchObject([
      { status: 'FAILED', amountPaise: 1_500_000, failureReason: 'No payment was made.' },
      { status: 'PENDING', amountPaise: RENT },
    ]);
  });

  it('an amount that can`t be paid leaves it alone', async () => {
    await open(1_500_000);
    expect((await pay(priya, RENT + 1)).status).toBe(400);
    expect(await statuses()).toEqual(['PENDING']);
    expect(fakeRazorpay.asked).toEqual([]);
  });

  it.each([
    ['the same amount', 1_500_000],
    ['another amount', 1_600_000],
  ])('paid, and we hadn`t heard: applied, and nothing new starts (%s)', async (_name, amount) => {
    const { orderId } = await open(1_500_000);
    fakeRazorpay.addPayment(orderId);
    expect(await refusal(pay(priya, amount))).toEqual([
      409,
      'PAYMENT_ARRIVED',
      'Your payment of ₹15,000 on INV-2026-000901 has just arrived, so nothing new was started.',
    ]);
    expect(await statuses()).toEqual(['SUCCEEDED']);
    expect(fakeRazorpay.orders).toHaveLength(1);
    await expectLedgerConsistent(world.home);
  });

  it('the bank has approved it: another amount has to wait; the same amount gets it back', async () => {
    const { orderId } = await open(1_500_000);
    fakeRazorpay.addPayment(orderId, { status: 'authorized' });
    expect(await refusal(pay(priya, 1_600_000))).toEqual([
      409,
      'PAYMENT_IN_PROGRESS',
      'Your bank has approved your payment of ₹15,000 on INV-2026-000901, and Razorpay is still collecting it. Wait a few minutes, then look again.',
    ]);
    expect((await pay(priya, 1_500_000)).body).toMatchObject({ created: false, orderId });
    expect(await statuses()).toEqual(['PENDING']);
  });

  it.each([1_500_000, 1_600_000])(
    'captured differently: the question, even after "pay anyway" (%i)',
    async (amount) => {
      const { orderId } = await open(1_500_000);
      fakeRazorpay.addPayment(orderId, { amountPaise: 1_400_000 });
      expect(await refusal(pay(priya, amount, { confirmNeedsCheck: true }))).toEqual([
        409,
        'PAYMENT_NEEDS_CHECK',
        'A payment of ₹15,000 by Priya Sharma on 10 Dec is waiting for the Owner to check it. Paying again may mean paying twice.',
      ]);
      expect(fakeRazorpay.orders).toHaveLength(1);
      // They've seen it now.
      expect((await pay(priya, amount, { confirmNeedsCheck: true })).status).toBe(201);
    },
  );

  it('Razorpay can`t say what became of it: 502 that doesn`t promise they weren`t charged', async () => {
    await open(1_500_000);
    fakeRazorpay.failNext();
    expect(await refusal(pay(priya, 1_600_000))).toEqual([
      502,
      'GATEWAY_ERROR',
      "Razorpay couldn't tell us whether your earlier payment of ₹15,000 went through. Try again in a minute.",
    ]);
    expect(await statuses()).toEqual(['PENDING']);
  });

  it('releasing it lets waiting credit in first, so the new amount is checked again', async () => {
    await open(RENT);
    await addCredit(world.home, 1_000_000);
    expect(await refusal(pay(priya, RENT - 200))).toEqual([
      400,
      undefined,
      'You can pay at most ₹21,000 now.',
    ]);
    expect(fakeRazorpay.orders).toHaveLength(1); // no second order
    expect((await pay(priya, 2_100_000)).status).toBe(201);
    await expectLedgerConsistent(world.home);
  });

  it('a roommate`s order for the same amount isn`t mine', async () => {
    const theirs = await addOnlineOrder(invoiceId, 1_000_000, { payer: world.arjun });
    const res = await pay(priya, 1_000_000);
    expect(res.status).toBe(201);
    expect(res.body.orderId).not.toBe(theirs.orderId);
    expect(fakeRazorpay.asked).toEqual([]);
  });

  it('nor is mine on another invoice', async () => {
    await open(1_000_000);
    const other = await addInvoice(world.home, 902);
    expect((await pay(priya, 1_000_000, {}, other)).status).toBe(201);
    expect(await statuses()).toEqual(['PENDING']);
  });
});

// ── A payment the Owner still has to check ──

describe('PAYMENT_NEEDS_CHECK', () => {
  // A payment Razorpay captured for ₹1 less, on `day` at 23:00 UTC: the next day in India.
  async function flagged(payer: string, amountPaise: number, day: string, id = invoiceId) {
    const { id: paymentId } = await addOnlineOrder(id, amountPaise, { payer });
    await capture(paymentId, { amountPaise: amountPaise - 100 });
    await prisma.payment.update({
      where: { id: paymentId },
      data: { createdAt: new Date(`${day}T23:00:00.000Z`) },
    });
    return paymentId;
  }

  it.each(['priya', 'arjun'] as const)(
    'asks first, whoever paid (%s), and creates nothing',
    async (payer) => {
      await flagged(world[payer], 1_500_000, '2026-12-08');
      const name = payer === 'priya' ? 'Priya Sharma' : 'Arjun Mehta';
      expect(await refusal(pay(priya, RENT))).toEqual([
        409,
        'PAYMENT_NEEDS_CHECK',
        `A payment of ₹15,000 by ${name} on 9 Dec is waiting for the Owner to check it. Paying again may mean paying twice.`,
      ]);
      expect((await pay(priya, RENT, { confirmNeedsCheck: false })).status).toBe(409);
      expect(fakeRazorpay.orders).toHaveLength(1); // the flagged one

      expect((await pay(priya, RENT, { confirmNeedsCheck: true })).status).toBe(201);
    },
  );

  it('names them all', async () => {
    await flagged(world.priya, 1_500_000, '2026-12-08');
    await flagged(world.arjun, 100_000, '2026-12-09');
    expect((await refusal(pay(priya, RENT)))[2]).toBe(
      'Payments of ₹15,000 by Priya Sharma on 9 Dec and ₹1,000 by Arjun Mehta on 10 Dec are waiting for the Owner to check them. Paying again may mean paying twice.',
    );
  });

  it('only this invoice counts, and only until the Owner has resolved it', async () => {
    const id = await flagged(world.priya, 1_500_000, '2026-12-08');
    const other = await addInvoice(world.home, 902);
    expect((await pay(priya, 1_000_000, {}, other)).status).toBe(201);

    const resolved = await api(world.owner).post(`/payments/${id}/resolve-capture-problem`, {
      note: 'Refunded in the Razorpay dashboard',
    });
    expect(resolved.status).toBe(200);
    expect((await pay(priya, RENT)).status).toBe(201);
  });
});

// ── What changes while Razorpay creates the order ──

describe('while the order is being created no lock is held, so the last check decides', () => {
  // `change` runs inside the call to Razorpay. If checkout held the Lease by then, it would hang.
  function meanwhile(change: () => Promise<unknown>): void {
    const create = fakeRazorpay.createOrder.bind(fakeRazorpay);
    vi.spyOn(fakeRazorpay, 'createOrder').mockImplementationOnce(async (order) => {
      await change();
      return create(order);
    });
  }

  it('a roommate`s cash arrives: only the rest is free', async () => {
    meanwhile(() => recordCash(world.owner, invoiceId, world.arjun, 3_000_000));
    expect(await refusal(pay(priya, RENT))).toEqual([
      400,
      undefined,
      'You can pay at most ₹1,000 now.',
    ]);
    expect(await payments()).toHaveLength(1); // the cash
  });

  it('an earlier payment turns out to need the Owner: the tenant is asked after all', async () => {
    const { id } = await addOnlineOrder(invoiceId, 1_000_000, { payer: world.arjun });
    meanwhile(() => capture(id, { amountPaise: 900_000 }));
    expect(await refusal(pay(priya, 1_000_000))).toEqual([
      409,
      'PAYMENT_NEEDS_CHECK',
      expect.any(String),
    ]);
    expect(await payments()).toHaveLength(1);
  });
});

// ── Razorpay and the limit ──

describe('when no order can be created', () => {
  it('Razorpay doesn`t answer: 502, nothing stored, and they can try again', async () => {
    const before = await moneyRows();
    fakeRazorpay.failNext();
    expect(await refusal(pay(priya, RENT))).toEqual([
      502,
      'GATEWAY_ERROR',
      "Razorpay didn't answer. You haven't been charged. Try again.",
    ]);
    expect(await moneyRows()).toEqual(before);
    expect((await pay(priya, RENT)).status).toBe(201);
  });

  it('Razorpay refuses it: PAYMENT_REFUSED at the amount, not a 500', async () => {
    fakeRazorpay.failNext(new PaymentRefusedError());
    const res = await pay(priya, RENT);
    const message = 'Razorpay refused this payment. Try a smaller amount or ask the Owner.';
    expect([res.status, res.body.error]).toEqual([
      400,
      { code: 'PAYMENT_REFUSED', message, details: [{ path: ['amountPaise'], message }] },
    ]);
    expect(await payments()).toEqual([]);
  });

  it('10 per tenant in 15 minutes; only those that reach Razorpay count', async () => {
    for (let i = 0; i < CHECKOUT_LIMIT; i++) {
      expect((await pay(priya, RENT + 1)).status).toBe(400); // a typo is free
    }
    for (let i = 0; i < CHECKOUT_LIMIT; i++) {
      expect((await pay(priya, RENT)).status).toBe(i === 0 ? 201 : 200);
    }
    const asked = fakeRazorpay.asked.length;
    const res = await pay(priya, RENT);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(fakeRazorpay.asked).toHaveLength(asked);

    const other = await addInvoice(world.home, 902);
    expect((await pay(priya, 1_000_000, {}, other)).status).toBe(429); // per tenant
    expect((await pay(arjun, 1_000_000, {}, other)).status).toBe(201);
  });
});
