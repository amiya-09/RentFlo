import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare } from '../../lib/tenantLocks.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { capture } from '../../test/onlinePaymentHelpers.js';
import { coTenant, mePost, primary, tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { readForCheckout } from './payments.checkout.reads.js';

// Piece 35a's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about (ARCHITECTURE §5 "Checkout"). NOW is 12:00 on 10 Dec in India.

vi.mock('../../lib/razorpay.js', async () => {
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { razorpay: fake };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('./payments.checkout.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.checkout.reads.js')>();
  return { ...actual, readForCheckout: vi.fn(actual.readForCheckout) };
});
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare) };
});
const real = await vi.importActual<typeof import('./payments.checkout.reads.js')>(
  './payments.checkout.reads.js',
);
const realLocks = await vi.importActual<typeof import('../leases/leases.locks.js')>(
  '../leases/leases.locks.js',
);
const realTenantLocks = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
  '../../lib/tenantLocks.js',
);

const RENT = 3_100_000;
const DEPOSIT = 6_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
  fakeRazorpay.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Priya and Arjun share flat 101.
async function setup(fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const arjun = await newTenant(owner, 'Arjun Mehta', 'arjun@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [primary(priya), coTenant(arjun)],
    fixture,
  );
  return { owner, priya, leaseId, tokens: [await tokenOf(priya), await tokenOf(arjun)] as const };
}

function pay(token: string, invoiceId: string, amountPaise: number) {
  return track(mePost(token, `/invoices/${invoiceId}/pay`, { amountPaise }));
}

// Pauses the next checkout right after it has read the invoice under its locks, before it
// inserts. The first read is the one without locks.
function pauseCheckout(): Promise<void> {
  vi.mocked(readForCheckout).mockImplementationOnce(real.readForCheckout);
  return pauseAfter(vi.mocked(readForCheckout), real.readForCheckout);
}

async function pendingOn(invoiceId: string): Promise<number[]> {
  const rows = await prisma.payment.findMany({
    where: { invoiceId, status: 'PENDING' },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => row.amountPaise);
}

describe('two checkouts at once', () => {
  async function rent() {
    const { tokens, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: RENT });
    return { tokens, invoiceId };
  }

  it('R-pay2on: two roommates each pay it all: one order, one 400', async () => {
    const { tokens, invoiceId } = await rent();
    const locked = pauseCheckout();
    const first = pay(tokens[0], invoiceId, RENT);
    await locked;
    const second = pay(tokens[1], invoiceId, RENT);

    expect((await first.promise).status).toBe(201);
    const refused = await second.promise;
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual([
      {
        path: ['amountPaise'],
        message:
          'Nothing more can be paid on INV-2026-000901 right now: ₹31,000 is being paid by Priya Sharma.',
      },
    ]);
    expect(await pendingOn(invoiceId)).toEqual([RENT]);
  });

  it('R-dblclick: the same part payment twice: one payment, its order for both', async () => {
    const { tokens, invoiceId } = await rent();
    const locked = pauseCheckout();
    const first = pay(tokens[0], invoiceId, 1_000_000);
    await locked;
    const second = pay(tokens[0], invoiceId, 1_000_000);

    const [created, reused] = [await first.promise, await second.promise];
    expect([created.status, reused.status]).toEqual([201, 200]);
    expect(reused.body).toEqual({ ...created.body, created: false });
    expect(await pendingOn(invoiceId)).toEqual([1_000_000]);
    // The second click's own order exists at Razorpay, but nobody was ever given its id.
    expect(fakeRazorpay.orders).toHaveLength(2);
  });

  it('R-twotabs: two amounts at once: one payment, the other is told', async () => {
    const { tokens, invoiceId } = await rent();
    const locked = pauseCheckout();
    const first = pay(tokens[0], invoiceId, 1_000_000);
    await locked;
    const second = pay(tokens[0], invoiceId, 1_200_000);

    expect((await first.promise).status).toBe(201);
    const refused = await second.promise;
    expect([refused.status, refused.body.error]).toEqual([
      409,
      {
        code: 'PAYMENT_IN_PROGRESS',
        message:
          "You've just started paying ₹10,000 on INV-2026-000901 in another window. Try again.",
      },
    ]);
    expect(await pendingOn(invoiceId)).toEqual([1_000_000]);
  });
});

// A credit note of ₹21,000 on a ₹31,000 invoice pays that invoice first.
describe('R-paycred: a checkout and a credit note', () => {
  async function rent() {
    const { owner, tokens, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: RENT });
    const creditNote = () =>
      track(
        api(owner).post(`/invoices/${invoiceId}/credit-notes`, {
          amountPaise: 2_100_000,
          reason: 'Moved out on the 10th',
        }),
      );
    const state = async () => {
      const invoice = await prisma.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { lease: true },
      });
      return [invoice.status, invoice.paidPaise, invoice.lease.creditBalancePaise];
    };
    return { priya: tokens[0], leaseId, invoiceId, creditNote, state };
  }

  it('A: the checkout first: its amount is reserved, and the credit waits', async () => {
    const { priya, leaseId, invoiceId, creditNote, state } = await rent();
    const locked = pauseCheckout();
    const paying = pay(priya, invoiceId, RENT);
    await locked;
    const credited = creditNote();

    const checkout = await paying.promise;
    expect(checkout.status).toBe(201);
    expect((await credited.promise).status).toBe(201);
    expect(await state()).toEqual(['ISSUED', 0, 2_100_000]);
    await capture(checkout.body.paymentId);
    expect(await state()).toEqual(['PAID', RENT, 2_100_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('B: the credit first: only the rest can be paid', async () => {
    const { priya, leaseId, invoiceId, creditNote, state } = await rent();
    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
    const credited = creditNote();
    await locked;
    const paying = pay(priya, invoiceId, RENT); // its first look still sees ₹31,000 free

    expect((await credited.promise).status).toBe(201);
    const refused = await paying.promise;
    expect(refused.status).toBe(400);
    expect(refused.body.error.details[0].message).toBe('You can pay at most ₹10,000 now.');
    expect(await state()).toEqual(['PARTIALLY_PAID', 2_100_000, 0]);
    expect(await pendingOn(invoiceId)).toEqual([]);
    await expectLedgerConsistent(leaseId);
  });
});

// The four actions that stop a deposit invoice being collected (piece 30b). Either the payment
// is there first and the action refuses, or the invoice is over and the checkout does.
describe.each<{
  action: string;
  fixture: LeaseFixture;
  run: (
    owner: string,
    leaseId: string,
  ) => Promise<() => ReturnType<ReturnType<typeof api>['post']>>;
  after: string; // the deposit invoice, once the action has gone through
}>([
  {
    action: 'ending the lease',
    fixture: { startDate: '2026-12-01', endDate: '2027-10-31' },
    run: async (owner, leaseId) => () =>
      api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-10' }),
    after: 'CLOSED',
  },
  {
    action: 'backing out',
    fixture: { startDate: '2026-12-10', endDate: '2027-11-30' },
    run: async (owner, leaseId) => () => api(owner).post(`/leases/${leaseId}/back-out`, {}),
    after: 'CLOSED',
  },
  {
    action: 'activating the renewal',
    fixture: { startDate: '2026-01-01', endDate: '2026-12-31' },
    run: async (owner, leaseId) => {
      const renewed = await api(owner).post(`/leases/${leaseId}/renew`, {});
      expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
      return () => api(owner).post(`/leases/${renewed.body.lease.id}/activate`, {});
    },
    after: 'CLOSED',
  },
  {
    action: 'changing the deposit',
    fixture: { startDate: '2026-12-01', endDate: '2027-10-31' },
    run: async (owner, leaseId) => () =>
      api(owner).post(`/leases/${leaseId}/deposit-amount`, {
        depositPaise: 5_000_000,
        reason: 'Agreed on less',
      }),
    after: 'VOID',
  },
])('R-payend: a checkout and $action', ({ fixture, run, after }) => {
  async function deposit() {
    const { owner, tokens, leaseId } = await setup({ ...fixture, depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    const action = await run(owner, leaseId);
    const statusNow = async () =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).status;
    return { priya: tokens[0], leaseId, invoiceId, action, statusNow };
  }

  it('A: the checkout first: the action waits, then refuses', async () => {
    const { priya, leaseId, invoiceId, action, statusNow } = await deposit();
    const locked = pauseCheckout();
    const paying = pay(priya, invoiceId, DEPOSIT);
    await locked;
    const acted = track(action());

    expect((await paying.promise).status).toBe(201);
    const refused = await acted.promise;
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
    expect(await statusNow()).toBe('ISSUED');
    expect(await pendingOn(invoiceId)).toEqual([DEPOSIT]);
    await expectLedgerConsistent(leaseId);
  });

  it('B: the action first: the checkout waits, then refuses', async () => {
    const { priya, leaseId, invoiceId, action, statusNow } = await deposit();
    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
    const acted = track(action());
    await locked;
    const paying = pay(priya, invoiceId, DEPOSIT);

    const done = await acted.promise;
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const refused = await paying.promise;
    expect([refused.status, refused.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect(await statusNow()).toBe(after);
    expect(await pendingOn(invoiceId)).toEqual([]);
    await expectLedgerConsistent(leaseId);
  });
});

// The archive is refused either way, because the invoice is unpaid. What matters is that the
// two take the Tenant and the Lease in the same order.
describe('R-payarchon: a checkout and archiving the payer', () => {
  async function leaver() {
    const { owner, priya, tokens, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: RENT });
    const archive = () => track(api(owner).post(`/tenants/${priya}/archive`, {}));
    return { token: tokens[0], invoiceId, archive };
  }

  it('A: the checkout first', async () => {
    const { token, invoiceId, archive } = await leaver();
    const locked = pauseCheckout();
    const paying = pay(token, invoiceId, RENT);
    await locked;
    const archived = archive();
    expect((await paying.promise).status).toBe(201);
    const refused = await archived.promise;
    expect([refused.status, refused.body.error.code]).toEqual([409, 'ARCHIVE_BLOCKED']);
  });

  it('B: the archive first', async () => {
    const { token, invoiceId, archive } = await leaver();
    const locked = pauseAfter(
      vi.mocked(lockLeasesOfTenantForShare),
      realTenantLocks.lockLeasesOfTenantForShare,
    );
    const archived = archive();
    await locked;
    const paying = pay(token, invoiceId, RENT);
    const refused = await archived.promise;
    expect([refused.status, refused.body.error.code]).toEqual([409, 'ARCHIVE_BLOCKED']);
    expect((await paying.promise).status).toBe(201);
    expect(await pendingOn(invoiceId)).toEqual([RENT]);
  });
});
