import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import {
  coTenant,
  me,
  mePost,
  primary,
  signedCheckout,
  tokenOf,
} from '../../test/portalHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { entityFor, messageOf, post } from '../../test/webhookHelpers.js';
import { recheckFailed, reconcilePending } from './payments.reconcile.js';

// Piece 35b: online payments from beginning to end, through the real endpoints and jobs. Only
// Razorpay itself is a fake. Priya and Rahul share flat 101; the December rent is ₹31,000. The
// ledgers must add up after every step.

// The rest of the module stays real: the webhook reads its messages with it.
vi.mock('../../lib/razorpay.js', async (importOriginal) => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { ...(await importOriginal<typeof import('../../lib/razorpay.js')>()), razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const RENT = 3_100_000;
const DEPOSIT = 6_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T04:30:00.000Z')); // 10:00 in India
  vi.spyOn(console, 'log').mockImplementation(() => undefined); // the jobs' summary lines
  fakeRazorpay.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flat101() {
  await ownerToken(); // creates the Owner; a token lasts 15 minutes, so `owner()` signs new ones
  const { id: ownerId } = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  const owner = async () => api(await signAccessToken({ userId: ownerId, role: 'OWNER' }));
  const setup = await signAccessToken({ userId: ownerId, role: 'OWNER' });
  const [flatId] = await flatsOnOneFloor(setup, 1);
  const priya = await newTenant(setup, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(setup, 'Rahul Verma', 'rahul@example.com');
  const leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [primary(priya), coTenant(rahul)], {
    startDate: '2026-12-01',
    endDate: '2027-10-31',
    monthlyRentPaise: RENT,
    depositPaise: DEPOSIT,
  });
  await addInvoice(leaseId, 901, { type: 'DEPOSIT', status: 'PAID', totalPaise: DEPOSIT });
  const rentId = await addInvoice(leaseId, 902, {
    type: 'RENT',
    totalPaise: RENT,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
  });

  // Each of these is one step; the ledgers are checked after it.
  const step = async <T>(work: Promise<T>): Promise<T> => {
    const result = await work;
    await expectLedgerConsistent(leaseId);
    return result;
  };
  const opens = (tenantId: string, amountPaise: number) =>
    step(
      (async () => {
        const token = await tokenOf(tenantId);
        const res = await mePost(token, `/invoices/${rentId}/pay`, { amountPaise });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return { id: res.body.paymentId as string, orderId: res.body.orderId as string };
      })(),
    );
  const browserReports = (tenantId: string, order: { id: string; orderId: string }) =>
    step(
      (async () => {
        const paid = fakeRazorpay.addPayment(order.orderId);
        const body = signedCheckout(order.orderId, paid.id);
        return (await mePost(await tokenOf(tenantId), `/payments/${order.id}/verify`, body)).body;
      })(),
    );
  const webhook = (paymentId: string, eventId = `evt_${randomUUID()}`) =>
    step(
      (async () => {
        const res = await post(messageOf('payment.captured', await entityFor(paymentId)), {
          eventId,
        });
        expect(res.status).toBe(200);
      })(),
    );
  const ownerDoes = (path: string, body: object, status = 200) =>
    step(
      (async () => {
        const res = await (await owner()).post(path, body);
        expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(status);
        return res.body;
      })(),
    );
  const rent = async () =>
    (await me(await tokenOf(priya), `/invoices/${rentId}`)).body.invoice as Record<string, unknown>;
  const credit = async () =>
    (await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).creditBalancePaise;
  const statusOf = async (id: string) =>
    (await prisma.payment.findUniqueOrThrow({ where: { id } })).status;
  return {
    priya,
    rahul,
    leaseId,
    rentId,
    owner,
    step,
    opens,
    browserReports,
    webhook,
    ownerDoes,
    rent,
    credit,
    statusOf,
  };
}

function minutesLater(minutes: number): Date {
  const then = new Date(Date.now() + minutes * 60_000);
  vi.setSystemTime(then);
  return then;
}

describe('an amount changed half-way, and both orders paid', () => {
  // ₹15,000 is open in one window; Priya then starts ₹31,000. Razorpay can't cancel an order, so
  // the first window still works.
  async function changed() {
    const s = await flat101();
    const first = await s.opens(s.priya, 1_500_000);
    const second = await s.opens(s.priya, RENT);
    expect([await s.statusOf(first.id), await s.statusOf(second.id)]).toEqual([
      'FAILED',
      'PENDING',
    ]);
    // The old window, now. The invoice is promised to the new order, so all of it is credit.
    expect(await s.browserReports(s.priya, first)).toMatchObject({
      outcome: 'PAID',
      payment: { amountPaise: 1_500_000, appliedPaise: 0, creditedPaise: 1_500_000 },
    });
    expect(await s.rent()).toMatchObject({ status: 'ISSUED', paidPaise: 0 });
    expect(await s.credit()).toBe(1_500_000);
    return { ...s, second };
  }

  it('the new one pays the invoice, once; the old one waits as credit', async () => {
    const s = await changed();
    expect(await s.browserReports(s.priya, s.second)).toMatchObject({ outcome: 'PAID' });
    expect(await s.rent()).toMatchObject({ status: 'PAID', paidPaise: RENT });
    expect(await s.credit()).toBe(1_500_000);
  });

  it('the new one is never paid: the old one`s credit goes to the invoice', async () => {
    const s = await changed();
    expect(await s.step(reconcilePending(minutesLater(31)))).toMatchObject({ released: 1 });
    expect(await s.rent()).toMatchObject({ status: 'PARTIALLY_PAID', paidPaise: 1_500_000 });
    expect(await s.credit()).toBe(0);
  });
});

it('the whole story: two roommates, a walk-away, the end of the lease, late money, the refund', async () => {
  const s = await flat101();

  // 1. Priya pays her part, and her browser tells us.
  const hers = await s.opens(s.priya, 1_500_000);
  expect(await s.browserReports(s.priya, hers)).toMatchObject({
    outcome: 'PAID',
    invoice: { status: 'PARTIALLY_PAID', availablePaise: 1_600_000 },
  });

  // 2. Rahul opens the rest and walks away. The poll gives up on it after 30 minutes.
  const walkedAway = await s.opens(s.rahul, 1_600_000);
  expect(await s.rent()).toMatchObject({ pendingPaise: 1_600_000, canPay: false });
  expect(await s.step(reconcilePending(minutesLater(29)))).toMatchObject({ unchanged: 1 });
  expect(await s.step(reconcilePending(minutesLater(2)))).toMatchObject({ released: 1 });
  expect(await s.rent()).toMatchObject({ pendingPaise: 0, canPay: true });

  // 3. He pays after all, in a new window, and closes the browser. The webhook comes twice.
  const his = await s.opens(s.rahul, 1_600_000);
  expect(his.orderId).not.toBe(walkedAway.orderId);
  await s.webhook(his.id, 'evt_his');
  await s.webhook(his.id, 'evt_his');
  expect(await s.rent()).toMatchObject({ status: 'PAID', paidPaise: RENT });
  expect(await s.credit()).toBe(0);

  // 4. They move out. The Owner gives the deposit back and settles it.
  vi.setSystemTime(new Date('2026-12-31T06:30:00.000Z'));
  await s.ownerDoes(`/leases/${s.leaseId}/end`, { moveOutDate: '2026-12-31' });
  const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
    where: { leaseId: s.leaseId },
  });
  const refundOf = (amountPaise: number, payeeTenantId: string, paidOn: string) => ({
    requestId: randomUUID(),
    amountPaise,
    method: 'UPI',
    paidOn,
    payeeTenantId,
    reference: 'UTR 4021 7788 1290',
  });
  await s.ownerDoes(
    `/deposits/${depositId}/refunds`,
    refundOf(DEPOSIT, s.priya, '2026-12-31'),
    201,
  );
  await s.ownerDoes(`/deposits/${depositId}/settle`, {});

  // 5. Rahul had paid the first window too, and the webhook that said so was lost. The daily
  //    re-check finds it. Nothing is owed any more, so all of it is credit.
  fakeRazorpay.addPayment(walkedAway.orderId);
  vi.setSystemTime(new Date('2027-01-01T06:30:00.000Z'));
  expect(await s.step(recheckFailed(new Date()))).toMatchObject({ checked: 1, applied: 1 });
  expect(await s.statusOf(walkedAway.id)).toBe('SUCCEEDED');
  expect(await s.rent()).toMatchObject({ status: 'PAID', paidPaise: RENT });
  const toDo = async () => {
    const asOwner = await s.owner();
    const late = (await asOwner.get('/payments?lateCapture=true')).body.items;
    const credits = (await asOwner.get('/leases?creditToRefund=true')).body.items;
    return [
      late.map((row: { id: string }) => row.id),
      credits.map((row: { id: string; creditBalancePaise: number }) => [
        row.id,
        row.creditBalancePaise,
      ]),
    ];
  };
  expect(await toDo()).toEqual([[walkedAway.id], [[s.leaseId, 1_600_000]]]);
  // It's owed to the tenants, so neither can be archived yet.
  const archive = async (tenantId: string) =>
    (await (await s.owner()).post(`/tenants/${tenantId}/archive`, {})).status;
  expect(await archive(s.rahul)).toBe(409);

  // 6. The Owner pays it back. Nothing is left to do, and both can be archived.
  await s.ownerDoes(
    `/leases/${s.leaseId}/credit/refunds`,
    refundOf(1_600_000, s.rahul, '2027-01-01'),
    201,
  );
  expect(await s.credit()).toBe(0);
  expect((await toDo())[1]).toEqual([]);
  expect([await archive(s.rahul), await archive(s.priya)]).toEqual([200, 200]);

  // Every rupee that came in through Razorpay has a receipt, in order and without a gap.
  const receipts = await prisma.payment.findMany({
    where: { method: 'RAZORPAY' },
    orderBy: { receiptNumber: 'asc' },
    select: { amountPaise: true, receiptNumber: true },
  });
  expect(receipts).toEqual([
    { amountPaise: 1_500_000, receiptNumber: 'RCPT-2026-000001' },
    { amountPaise: 1_600_000, receiptNumber: 'RCPT-2026-000002' },
    { amountPaise: 1_600_000, receiptNumber: 'RCPT-2027-000001' },
  ]);
});
