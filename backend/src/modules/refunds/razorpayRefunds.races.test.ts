import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { capture, payIdOf } from '../../test/onlinePaymentHelpers.js';
import { portalWorld } from '../../test/portalHelpers.js';
import { api, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { onlineLease } from '../../test/razorpayRefundHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { checkSource } from './razorpayRefund.source.js';

// Piece 38c's races. Run 10× on the real code and 10× on mutants without the guard each is
// about (ARCHITECTURE §5 "Refunds through Razorpay"). NOW is 12:00 on 17 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});

// The real functions wrapped in vi.fn, so a test can pause a request right after one: the
// Lease lock (lockLeaseChain takes it too), and the source check, run under that lock.
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
vi.mock('./razorpayRefund.source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./razorpayRefund.source.js')>();
  return { ...actual, checkSource: vi.fn(actual.checkSource) };
});
const realLocks = await vi.importActual<typeof import('../leases/leases.locks.js')>(
  '../leases/leases.locks.js',
);
const realSource = await vi.importActual<typeof import('./razorpayRefund.source.js')>(
  './razorpayRefund.source.js',
);

const NOW = new Date('2026-12-17T06:30:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fakeRazorpay.reset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function throughRazorpay(amountPaise: number, sourcePaymentId: string) {
  return { requestId: randomUUID(), amountPaise, method: 'RAZORPAY', sourcePaymentId };
}

// The first request pauses holding its locks. Whether the second was still waiting 200ms
// later; checked after the outcome, so a mutant fails on what it does to the money first.
async function waiting(second: { isDone: () => boolean }): Promise<boolean> {
  await wait(200);
  return !second.isDone();
}

describe('races', () => {
  it('R-rsrc: two ₹10,000 refunds through one ₹17,000 payment: one 201, one 400', async () => {
    const s = await onlineLease();
    await s.end();
    const depositId = await s.depositId();
    const send = () =>
      api(s.owner).post(`/deposits/${depositId}/refunds`, throughRazorpay(1_000_000, s.sourceId));

    const checked = pauseAfter(vi.mocked(checkSource), realSource.checkSource);
    const first = track(send());
    await checked; // the first has measured the payment's room, under the chain's locks
    const second = track(send());
    const waited = await waiting(second);

    const [a, b] = await Promise.all([first.promise, second.promise]);
    expect([a.status, b.status]).toEqual([201, 400]);
    expect(b.body.error.details).toEqual([
      {
        path: ['sourcePaymentId'],
        message: expect.stringMatching(/^At most ₹7,000 of RCPT-2026-\d{6} can still go back/),
      },
    ]);
    expect(fakeRazorpay.refundRequests).toHaveLength(1);
    await expectLedgerConsistent(s.leaseId);
    expect(waited, 'the second waits for the Lease lock').toBe(true);
  });

  it('R-rsettle: settling while a refund is being written waits, then is refused', async () => {
    const s = await onlineLease();
    await s.end();
    expect((await s.refund(DEPOSIT - 1_000_000)).status).toBe(201); // the rest, by hand
    fakeRazorpay.answerRefunds('pending');
    const depositId = await s.depositId();

    const checked = pauseAfter(vi.mocked(checkSource), realSource.checkSource);
    const refund = track(
      api(s.owner).post(`/deposits/${depositId}/refunds`, throughRazorpay(1_000_000, s.sourceId)),
    );
    await checked;
    const settle = track(s.settle());
    const waited = await waiting(settle);

    const [made, settled] = await Promise.all([refund.promise, settle.promise]);
    expect(made.status).toBe(201);
    expect(settled.status).toBe(409);
    expect(settled.body.error.code).toBe('REFUND_IN_PROGRESS');
    const deposit = await prisma.deposit.findUniqueOrThrow({ where: { id: depositId } });
    expect(deposit.status).toBe('IN_SETTLEMENT'); // a later failure can still be undone
    await expectLedgerConsistent(s.leaseId);
    expect(waited, 'settling waits for the Lease lock').toBe(true);
  });

  it('R-rarch: archiving the payer while their credit refund is written: no deadlock, refused', async () => {
    const s = await onlineLease();
    await s.end();
    expect((await s.refund(DEPOSIT)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    await s.creditNote(s.november, 300_000);
    vi.setSystemTime(new Date(NOW.getTime() + 24 * 60 * 60_000)); // her last day has passed
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const token = await signAccessToken({ userId: owner.id, role: 'OWNER' }); // s.owner's expired
    fakeRazorpay.answerRefunds('pending');

    const checked = pauseAfter(vi.mocked(checkSource), realSource.checkSource);
    const refund = track(
      api(token).post(`/leases/${s.leaseId}/credit/refunds`, throughRazorpay(300_000, s.sourceId)),
    );
    await checked; // Priya FOR SHARE, her lease FOR UPDATE
    const archive = track(api(token).post(`/tenants/${s.priya}/archive`, {}));
    const waited = await waiting(archive);

    const [made, archived] = await Promise.all([refund.promise, archive.promise]);
    expect(made.status).toBe(201);
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have refunds through Razorpay in progress: RFD-2026-000002. First wait for Razorpay to finish the refunds.",
    });
    const priya = await prisma.tenant.findUniqueOrThrow({ where: { id: s.priya } });
    expect(priya.archivedAt).toBeNull();
    expect(waited, 'archiving waits for Priya`s row').toBe(true);
  });

  describe('a capture problem', () => {
    // Razorpay captured ₹4,000 of Priya's ₹5,000 order. Its refunds stay pending, so the
    // problem stays open and the second request sees the first one's refund, not a resolution.
    async function flaggedPayment() {
      const world = await portalWorld();
      const invoiceId = await addInvoice(world.home, 901);
      const flagged = await addPendingPayment(invoiceId, 500_000, world.priya);
      expect((await capture(flagged, { amountPaise: 400_000 })).outcome).toBe('MISMATCH');
      const { razorpayOrderId } = await prisma.payment.findUniqueOrThrow({
        where: { id: flagged },
      });
      fakeRazorpay.addOrder(razorpayOrderId!, 500_000);
      fakeRazorpay.addPayment(razorpayOrderId!, { id: payIdOf(flagged), amountPaise: 400_000 });
      fakeRazorpay.answerRefunds('pending', 'pending');
      const refund = () => api(world.owner).post(`/payments/${flagged}/refund-capture-problem`, {});
      const resolve = () =>
        api(world.owner).post(`/payments/${flagged}/resolve-capture-problem`, { note: 'Sorted' });
      return { flagged, refund, resolve };
    }

    it('R-cpdbl: two refund clicks at once: one 201, one 409, one refund at Razorpay', async () => {
      const { flagged, refund } = await flaggedPayment();
      const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
      const first = track(refund());
      await locked;
      const second = track(refund());
      const waited = await waiting(second);

      const [a, b] = await Promise.all([first.promise, second.promise]);
      expect([a.status, b.status]).toEqual([201, 409]);
      expect(b.body.error.code).toBe('REFUND_IN_PROGRESS');
      expect(await prisma.razorpayRefund.count({ where: { paymentId: flagged } })).toBe(1);
      expect(fakeRazorpay.refundRequests).toHaveLength(1);
      expect(waited, 'the second click waits for the Lease lock').toBe(true);
    });

    it('R-cpres: resolving while the refund is written waits, then is refused', async () => {
      const { flagged, refund, resolve } = await flaggedPayment();
      const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
      const refunding = track(refund());
      await locked;
      const resolving = track(resolve());
      const waited = await waiting(resolving);

      const [made, resolved] = await Promise.all([refunding.promise, resolving.promise]);
      expect(made.status).toBe(201);
      expect(resolved.status).toBe(409);
      expect(resolved.body.error.code).toBe('REFUND_IN_PROGRESS');
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
      expect(payment.captureResolvedAt).toBeNull(); // processed, the refund resolves it itself
      expect(waited, 'resolving waits for the Lease lock').toBe(true);
    });
  });
});
