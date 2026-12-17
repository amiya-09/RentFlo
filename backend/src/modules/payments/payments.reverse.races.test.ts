import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { readReversal } from './payments.reads.js';

// Piece 25c's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about. NOW is 12:00 on 10 Dec in India. Invoices are ₹10,000.

// The real functions wrapped in vi.fn, so a test can pause a request right after one.
vi.mock('./payments.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payments.reads.js')>();
  return { ...actual, readReversal: vi.fn(actual.readReversal) };
});
vi.mock('../leases/leases.members.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.members.js')>();
  return { ...actual, assertNoArchivedMember: vi.fn(actual.assertNoArchivedMember) };
});
vi.mock('../credit/credit.apply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../credit/credit.apply.js')>();
  return { ...actual, applyLeaseCredit: vi.fn(actual.applyLeaseCredit) };
});
const real = await vi.importActual<typeof import('./payments.reads.js')>('./payments.reads.js');
const realMembers = await vi.importActual<typeof import('../leases/leases.members.js')>(
  '../leases/leases.members.js',
);
const realCredit = await vi.importActual<typeof import('../credit/credit.apply.js')>(
  '../credit/credit.apply.js',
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
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(flatId!, status, [{ tenantId: priya, role: 'PRIMARY' }]);
  const invoiceId = await addInvoice(leaseId, 901);
  const pay = async (amountPaise: number) => {
    const res = await api(owner).post(`/invoices/${invoiceId}/payments`, {
      method: 'CASH',
      amountPaise,
      paidOn: '2026-12-10',
      payerTenantId: priya,
      requestId: randomUUID(),
    });
    expect(res.status).toBe(201);
    return res.body.payment.id as string;
  };
  return { owner, priya, leaseId, invoiceId, pay };
}

function reverse(token: string, paymentId: string) {
  return api(token).post(`/payments/${paymentId}/reverse`, { reason: 'Typo' });
}

describe('races', () => {
  it('R-spent: a charge spends the credit first, so reversing its source is refused', async () => {
    const { owner, leaseId, pay } = await setup();
    const paymentId = await pay(1_500_000); // ₹5,000 of credit
    // The charge has spent the credit but hasn't committed.
    const spent = pauseAfter(vi.mocked(applyLeaseCredit), realCredit.applyLeaseCredit);

    const charge = track(
      api(owner).post('/invoices', {
        leaseId,
        lines: [{ kind: 'OTHER', description: 'Plumber visit', amountPaise: 300_000 }],
      }),
    );
    await spent;
    const reversal = track(reverse(owner, paymentId));
    const [a, b] = [await charge.promise, await reversal.promise];

    expect([a.status, b.status]).toEqual([201, 409]);
    expect(b.body.error.code).toBe('CREDIT_SPENT');
    expect(b.body.error.message).toContain('First reverse: ₹3,000 credit on INV-2026-000001.');
    await expectLedgerConsistent(leaseId);
  });

  it('R-rev2: a double click reverses once; the other payment on the invoice is intact', async () => {
    const { owner, leaseId, invoiceId, pay } = await setup();
    const wrong = await pay(400_000);
    await pay(500_000);
    // Paused after it read "still SUCCEEDED".
    const read = pauseAfter(vi.mocked(readReversal), real.readReversal);

    const first = track(reverse(owner, wrong));
    await read;
    const second = track(reverse(owner, wrong));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body.error.code).toBe('INVALID_STATUS');
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.paidPaise).toBe(500_000);
    expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_REVERSED' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  it('R-revarch: an archive waits for a reversal, then sees the invoice is owed', async () => {
    const { owner, priya, leaseId, pay } = await setup('ENDED');
    const paymentId = await pay(1_000_000);
    // Paused after it read "nobody is archived".
    const checked = pauseAfter(
      vi.mocked(assertNoArchivedMember),
      realMembers.assertNoArchivedMember,
    );

    const reversal = track(reverse(owner, paymentId));
    await checked;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    const [a, b] = [await reversal.promise, await archive.promise];

    expect([a.status, b.status]).toEqual([200, 409]);
    expect(b.body.error.code).toBe('ARCHIVE_BLOCKED');
    await expectLedgerConsistent(leaseId);
  });
});
