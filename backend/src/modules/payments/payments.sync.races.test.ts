import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { addOnlineOrder } from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readPayable } from './payments.reads.js';
import { reconcilePending } from './payments.reconcile.js';

// Piece 34b's race, run 10× on the real code and 10× with the Lease lock and the status
// condition both removed (each alone is enough, as in R-cap2). NOW is 12:00 on 10 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return { ...actual, readPayable: vi.fn(actual.readPayable) };
});
const real = await vi.importActual<typeof import('./payments.reads.js')>('./payments.reads.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
  fakeRazorpay.reset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('R-check2: the poll and the Owner`s check find one capture at once; it counts once', async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [
    { tenantId: priya, role: 'PRIMARY' },
  ]);
  const invoiceId = await addInvoice(leaseId, 901, { totalPaise: 2_000_000 });
  const { id, orderId } = await addOnlineOrder(invoiceId, 1_000_000, { ageMinutes: 12 });
  fakeRazorpay.addPayment(orderId);
  const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

  const poll = track(reconcilePending(new Date()));
  await read; // the poll is about to write
  const check = track(api(owner).post(`/payments/${id}/check`, {}));

  const run = await poll.promise;
  expect(run).toMatchObject({ checked: 1, noAnswer: 0, rateLimited: 0, errors: 0 });
  expect(run.applied + run.unchanged).toBe(1); // which of the two applies it doesn't matter
  const res = await check.promise;
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({
    outcome: 'PAID',
    payment: { receiptNumber: 'RCPT-2026-000001' },
    invoice: { status: 'PARTIALLY_PAID', paidPaise: 1_000_000 },
  });
  expect(fakeRazorpay.asked).toHaveLength(2); // both really asked
  const counter = await prisma.counter.findUniqueOrThrow({ where: { key: 'RECEIPT:2026' } });
  expect(counter.value).toBe(1);
  expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_SUCCEEDED' } })).toBe(1);
  await expectLedgerConsistent(leaseId);
});
