import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { creditedSoFar, readVoidState, writeVoid } from './invoices.corrections.js';

// Piece 24's races between credit notes, voids and issues. Each was run 10× on the real
// code and 10× on a mutant without the lock it's about. NOW is 12:00 on 10 Dec in India.
//
// The pause goes between the read that decides and the commit; anywhere earlier, a mutant
// without the lock would read after the other request had finished and look correct.

// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('./invoices.corrections.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./invoices.corrections.js')>();
  return {
    ...actual,
    creditedSoFar: vi.fn(actual.creditedSoFar),
    readVoidState: vi.fn(actual.readVoidState),
    writeVoid: vi.fn(actual.writeVoid),
  };
});
vi.mock('../credit/credit.apply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../credit/credit.apply.js')>();
  return { ...actual, applyLeaseCredit: vi.fn(actual.applyLeaseCredit) };
});
const real = await vi.importActual<typeof import('./invoices.corrections.js')>(
  './invoices.corrections.js',
);
const realCredit = await vi.importActual<typeof import('../credit/credit.apply.js')>(
  '../credit/credit.apply.js',
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup() {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const lease = (flat: number) =>
    addLeaseWithRoster(flats[flat]!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }], {
      endDate: '2027-11-30',
    });
  return { owner, leaseId: await lease(0), otherLeaseId: await lease(1) };
}

function creditNote(token: string, invoiceId: string, amountPaise: number) {
  return api(token).post(`/invoices/${invoiceId}/credit-notes`, { amountPaise, reason: 'Less' });
}

function voidIt(token: string, invoiceId: string) {
  return api(token).post(`/invoices/${invoiceId}/void`, { reason: 'Mistake' });
}

function charge(token: string, leaseId: string) {
  return api(token).post('/invoices', {
    leaseId,
    lines: [{ kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 }],
  });
}

describe('races', () => {
  it('R-cn2: two credit notes at once can`t credit more than the invoice', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: 1_500_000 });
    // Paused after it read "nothing credited yet", before it writes.
    const counted = pauseAfter(vi.mocked(creditedSoFar), real.creditedSoFar);

    const first = track(creditNote(owner, invoiceId, 1_000_000));
    await counted;
    const second = track(creditNote(owner, invoiceId, 800_000));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([201, 400]);
    expect(b.body.error.details[0].message).toContain('At most ₹5,000 can be credited');
    const sum = await prisma.creditTransaction.aggregate({
      where: { invoiceId, type: 'CREDIT_NOTE' },
      _sum: { amountPaise: true },
    });
    expect(sum._sum.amountPaise).toBe(1_000_000);
    await expectLedgerConsistent(leaseId);
  });

  it('R-void A: a void waits for a credit note, then sees it', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    // Paused with the credit paid onto the invoice, before the commit.
    const applied = pauseAfter(vi.mocked(applyLeaseCredit), realCredit.applyLeaseCredit);

    const first = track(creditNote(owner, invoiceId, 400_000));
    await applied;
    const second = track(voidIt(owner, invoiceId));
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

  it('R-void B: a credit note waits for a void, then is refused', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    // Paused after it read "nothing on this invoice", before it writes.
    const checked = pauseAfter(vi.mocked(readVoidState), real.readVoidState);

    const first = track(voidIt(owner, invoiceId));
    await checked;
    const second = track(creditNote(owner, invoiceId, 400_000));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status]).toEqual([200, 409]);
    expect(b.body.error.code).toBe('INVALID_STATUS');
    expect(await prisma.creditTransaction.count()).toBe(0);
    await expectLedgerConsistent(leaseId);
  });

  it('R-ctr: an issue never waits for an invoice row while holding the Counter', async () => {
    const { owner, leaseId, otherLeaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    // Credit beside an unpaid invoice: what's left when a pending payment that had reserved
    // the invoice fails. The next issue on this lease will pay invoice 901 with it.
    await addCredit(leaseId, 300_000);
    // Paused holding invoice 901's row, changed but not committed.
    const written = pauseAfter(vi.mocked(writeVoid), real.writeVoid, 1500);

    const voiding = track(voidIt(owner, invoiceId));
    await written;
    const sameLease = track(charge(owner, leaseId));
    await wait(300); // long enough to reach the Counter, if nothing stops it first
    const otherLease = track(charge(owner, otherLeaseId));
    await wait(600);
    // The same lease's charge waits on the Lease, before the Counter, so it's in nobody's way.
    expect(sameLease.isDone()).toBe(false);
    expect(otherLease.isDone()).toBe(true);

    const all = [await voiding.promise, await sameLease.promise, await otherLease.promise];
    expect(all.map((res) => res.status)).toEqual([200, 201, 201]);
    // The credit paid the new charge, not the void invoice.
    expect(all[1]!.body.invoice).toMatchObject({ status: 'PAID', number: 'INV-2026-000002' });
    expect(all[2]!.body.invoice.number).toBe('INV-2026-000001');
    await expectLedgerConsistent(leaseId);
  });

  it('R-apply: credit created while the job bills the month pays that month`s rent', async () => {
    const { owner, leaseId } = await setup();
    const november = await addInvoice(leaseId, 901, {
      type: 'RENT',
      status: 'PAID',
      totalPaise: 1_500_000,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    });
    // Paused after it found no unpaid invoice to pay, before the commit.
    const applied = pauseAfter(vi.mocked(applyLeaseCredit), realCredit.applyLeaseCredit);

    const note = track(creditNote(owner, november, 1_500_000));
    await applied;
    const job = track(runMonthlyBilling(new Date()));
    await wait(200);
    expect(job.isDone()).toBe(false);

    expect((await note.promise).status).toBe(201);
    expect(await job.promise).toMatchObject({ ran: true, created: 2, failed: 0 });
    const december = await prisma.invoice.findFirstOrThrow({
      where: { leaseId, type: 'RENT', status: { not: 'VOID' }, id: { not: november } },
    });
    expect(december).toMatchObject({ status: 'PAID', paidPaise: 1_500_000 });
    await expectLedgerConsistent(leaseId);
  });
});
