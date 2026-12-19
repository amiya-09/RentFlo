import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { capture } from '../../test/onlinePaymentHelpers.js';
import { ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { entityFor, eventRow, messageOf, post } from '../../test/webhookHelpers.js';
import { distributePayment } from '../payments/payments.distribute.js';
import { readPayable } from '../payments/payments.reads.js';

// Piece 32b's races. Each was run 10× on the real code and 10× on mutants without the guard
// it's about (ARCHITECTURE §4.4). A ₹20,000 invoice with ₹10,000 being paid, so that paying
// it twice would fit and only our own guards can stop it.

// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('../payments/payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payments/payments.reads.js')>();
  return { ...actual, readPayable: vi.fn(actual.readPayable) };
});
vi.mock('../payments/payments.distribute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payments/payments.distribute.js')>();
  return { ...actual, distributePayment: vi.fn(actual.distributePayment) };
});
const reads = await vi.importActual<typeof import('../payments/payments.reads.js')>(
  '../payments/payments.reads.js',
);
const distribute = await vi.importActual<typeof import('../payments/payments.distribute.js')>(
  '../payments/payments.distribute.js',
);

const AMOUNT = 1_000_000;
let leaseId: string;
let invoiceId: string;
let paymentId: string;
let body: string; // payment.captured

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
  invoiceId = await addInvoice(leaseId, 901, { totalPaise: 2 * AMOUNT });
  paymentId = await addPendingPayment(invoiceId, AMOUNT);
  body = messageOf('payment.captured', await entityFor(paymentId));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectPaidOnce() {
  const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  expect([invoice.status, invoice.paidPaise]).toEqual(['PARTIALLY_PAID', AMOUNT]);
  expect((await prisma.counter.findMany()).map((row) => row.value)).toEqual([1]);
  expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_SUCCEEDED' } })).toBe(1);
  await expectLedgerConsistent(leaseId);
}

const done = { eventType: 'payment.captured', acted: true, error: null };

describe('races', () => {
  it('R-evt2: one event delivered twice at once: both 200, applied once', async () => {
    const paused = pauseAfter(vi.mocked(readPayable), reads.readPayable);
    const first = track(post(body, { eventId: 'evt_1' }));
    await paused;
    const second = track(post(body, { eventId: 'evt_1' }));
    expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200]);
    expect(await eventRow('evt_1')).toEqual(done);
    expect(await prisma.webhookEvent.count()).toBe(1);
    await expectPaidOnce();
  });

  it('R-evtretry: the first delivery fails while the second waits: the second does the work', async () => {
    let reached!: () => void;
    const working = new Promise<void>((resolve) => (reached = resolve));
    vi.mocked(distributePayment).mockImplementationOnce(async () => {
      reached();
      await wait(500);
      throw new Error('the database went away');
    });
    const first = track(post(body, { eventId: 'evt_1' }));
    await working;
    const second = track(post(body, { eventId: 'evt_1' }));
    expect([(await first.promise).status, (await second.promise).status]).toEqual([500, 200]);
    expect(await eventRow('evt_1')).toEqual(done);
    await expectPaidOnce();
  });

  it('R-capweb A: another path reports the capture while the webhook is applying it', async () => {
    const paused = pauseAfter(vi.mocked(readPayable), reads.readPayable);
    const webhook = track(post(body, { eventId: 'evt_1' }));
    await paused;
    const other = track(capture(paymentId));
    const [answer, outcome] = [await webhook.promise, await other.promise];
    await expectPaidOnce();
    expect(answer.status).toBe(200);
    expect(await eventRow('evt_1')).toEqual(done);
    expect(outcome).toEqual({ outcome: 'ALREADY_APPLIED' }); // it waited for the webhook
  });

  it('R-capweb B: the webhook arrives while another path is applying it', async () => {
    const paused = pauseAfter(vi.mocked(readPayable), reads.readPayable);
    const other = track(capture(paymentId));
    await paused;
    const webhook = track(post(body, { eventId: 'evt_1' }));
    const [outcome, answer] = [await other.promise, await webhook.promise];
    await expectPaidOnce();
    expect(answer.status).toBe(200);
    expect(await eventRow('evt_1')).toEqual(done); // kept, and nothing to look into
    expect(outcome).toMatchObject({ outcome: 'APPLIED', appliedPaise: AMOUNT });
  });

  it('R-2evt: payment.captured and order.paid at once: applied once, both stored', async () => {
    const paused = pauseAfter(vi.mocked(readPayable), reads.readPayable);
    const first = track(post(body, { eventId: 'evt_1' }));
    await paused;
    const paid = messageOf('order.paid', await entityFor(paymentId));
    const second = track(post(paid, { eventId: 'evt_2' }));
    expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200]);
    expect(await eventRow('evt_1')).toEqual(done);
    expect(await eventRow('evt_2')).toEqual({ ...done, eventType: 'order.paid' });
    await expectPaidOnce();
  });

  it('R-failcap: payment.failed during a capture leaves no reason on the paid payment', async () => {
    // After the payment is marked SUCCEEDED, before the commit.
    const paused = pauseAfter(vi.mocked(distributePayment), distribute.distributePayment);
    const first = track(post(body, { eventId: 'evt_1' }));
    await paused;
    const declined = { status: 'failed', error_description: 'Card declined' };
    const late = messageOf('payment.failed', await entityFor(paymentId, declined));
    const second = track(post(late, { eventId: 'evt_2' }));
    expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200]);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    expect([payment.status, payment.failureReason]).toEqual(['SUCCEEDED', null]);
    await expectPaidOnce();
  });
});
