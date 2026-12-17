import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readPayable } from './payments.reads.js';

// Piece 25b's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about. NOW is 12:00 on 10 Dec in India. Invoices are ₹10,000.
//
// A payment is paused right after readPayable, the read that decides how it's split. Paused
// anywhere earlier, a mutant without the lock would read after the other request had
// finished and look correct.

// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return { ...actual, readPayable: vi.fn(actual.readPayable) };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockTenantById: vi.fn(actual.lockTenantById) };
});
const real = await vi.importActual<typeof import('./payments.reads.js')>('./payments.reads.js');
const realLocks = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
  '../../lib/tenantLocks.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(status: LeaseStatus = 'ACTIVE') {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const lease = (flat: number) =>
    addLeaseWithRoster(flats[flat]!, status, [{ tenantId: priya, role: 'PRIMARY' }]);
  return { owner, priya, leaseId: await lease(0), otherLeaseId: await lease(1) };
}

function bodyFor(payerTenantId: string, amountPaise: number) {
  return {
    method: 'CASH',
    amountPaise,
    paidOn: '2026-12-10',
    payerTenantId,
    requestId: randomUUID(),
  };
}

function pay(token: string, invoiceId: string, body: object) {
  return api(token).post(`/invoices/${invoiceId}/payments`, body);
}

describe('races', () => {
  it('R-pay2: two payments at once can`t overpay the invoice; the excess is credit', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const first = track(pay(owner, invoiceId, bodyFor(priya, 700_000)));
    await read;
    const second = track(pay(owner, invoiceId, bodyFor(priya, 700_000)));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.payment.appliedPaise).toBe(700_000);
    expect(b.body.payment).toMatchObject({ appliedPaise: 300_000, creditedPaise: 400_000 });
    expect(b.body.credit.balancePaise).toBe(400_000);
    await expectLedgerConsistent(leaseId);
  });

  it('R-paycn: a credit note waits for a payment, then its money stays as credit', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const first = track(pay(owner, invoiceId, bodyFor(priya, 1_000_000)));
    await read;
    const second = track(
      api(owner).post(`/invoices/${invoiceId}/credit-notes`, {
        amountPaise: 400_000,
        reason: 'Broken lift',
      }),
    );
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.invoice).toMatchObject({ status: 'PAID', paidPaise: 1_000_000 });
    expect(b.body.credit).toEqual({ applied: [], balancePaise: 400_000, sweptPaise: 0 });
    await expectLedgerConsistent(leaseId);
  });

  it('R-payvoid: a void waits for a payment, then is refused', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const first = track(pay(owner, invoiceId, bodyFor(priya, 400_000)));
    await read;
    const second = track(api(owner).post(`/invoices/${invoiceId}/void`, { reason: 'Mistake' }));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([201, 409]);
    expect(b.body.error.code).toBe('VOID_BLOCKED');
    expect(await prisma.invoice.findUnique({ where: { id: invoiceId } })).toMatchObject({
      status: 'PARTIALLY_PAID',
      paidPaise: 400_000,
      voidedAt: null,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('R-payarch: a payment queues behind an archive of its payer instead of deadlocking', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901);
    // The archive holds the Tenant and hasn't asked for the Lease yet.
    const locked = pauseAfter(vi.mocked(lockTenantById), realLocks.lockTenantById);

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await locked;
    const payment = track(pay(owner, invoiceId, bodyFor(priya, 1_000_000)));
    await wait(200);
    expect(payment.isDone()).toBe(false); // waiting on the payer, holding nothing
    const [archived, paid] = [await archive.promise, await payment.promise];

    expect([archived.status, paid.status]).toEqual([409, 201]);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED');
    expect(paid.body.invoice.status).toBe('PAID');
  });

  it('R-dup: a double click records one payment; the second gets it back', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const body = bodyFor(priya, 1_000_000);
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const first = track(pay(owner, invoiceId, body));
    await read;
    const second = track(pay(owner, invoiceId, body));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.payment.id).toBe(a.body.payment.id);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.creditTransaction.count()).toBe(0);
    await expectLedgerConsistent(leaseId);
  });

  it('R-dup2: one requestId on two leases at once: the index decides, as a 400', async () => {
    const { owner, priya, leaseId, otherLeaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const otherInvoiceId = await addInvoice(otherLeaseId, 902);
    const body = bodyFor(priya, 1_000_000);
    // Paused after it found no earlier payment with this id. The other lease's payment has
    // no lock in common with it, so it goes ahead and commits.
    const read = pauseAfter(vi.mocked(readPayable), real.readPayable);

    const first = track(pay(owner, invoiceId, body));
    await read;
    const second = track(pay(owner, otherInvoiceId, body));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([400, 201]);
    expect(a.body.error.details[0].path).toEqual(['requestId']);
    expect(await prisma.payment.count()).toBe(1);
    // The refused one gave its receipt number back.
    expect(await prisma.counter.findMany()).toEqual([{ key: 'RECEIPT:2026', value: 1 }]);
    await expectLedgerConsistent(leaseId);
    await expectLedgerConsistent(otherLeaseId);
  });
});
