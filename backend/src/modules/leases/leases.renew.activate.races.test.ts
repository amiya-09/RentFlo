import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import {
  addInvoice,
  expectLedgerConsistent,
  expectTransferConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';
import { lockLeaseChain } from './leases.chain.js';
import { readMoveOut } from './leases.end.reads.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// Piece 28b's races. Each was run 10× on the real code and 10× on a mutant without the guard
// it's about (ARCHITECTURE §5 "Activating a renewal"). NOW is 12:00 on 20 Nov 2026 in India,
// except in R-renjob. Priya's lease on flat 101 runs 1 to 30 Nov 2026; she renews from 1 Dec.
//
// An activation is paused right after it reads the old lease under its lock (readMoveOut),
// before its first write: once it has written a row, that row is held by the write alone and
// would hide a missing FOR UPDATE.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('./leases.end.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.end.reads.js')>();
  return { ...actual, readMoveOut: vi.fn(actual.readMoveOut) };
});
vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const realReads =
  await vi.importActual<typeof import('./leases.end.reads.js')>('./leases.end.reads.js');
const realLocks = await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js');

const NOW = new Date('2026-11-20T06:30:00.000Z');
const RENT = 3_100_000;
const DEPOSIT = 6_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => undefined); // the job's summary line
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The old lease with ₹20,000 of its ₹60,000 deposit collected and November paid, and a renewal
// draft from 1 Dec with the same ₹60,000 deposit.
async function setup({ held = 2_000_000, november = true } = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const oldId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      monthlyRentPaise: RENT,
      depositPaise: DEPOSIT,
    },
  );
  const depositInvoice = await addInvoice(oldId, 901, {
    type: 'DEPOSIT',
    status: held === DEPOSIT ? 'PAID' : 'PARTIALLY_PAID',
    totalPaise: DEPOSIT,
    paidPaise: held,
    issueDate: '2026-11-01',
    dueDate: '2026-11-05',
  });
  const novemberId = !november
    ? null
    : await addInvoice(oldId, 911, {
        type: 'RENT',
        status: 'PAID',
        totalPaise: RENT,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        issueDate: '2026-11-01',
        dueDate: '2026-11-05',
      });
  const renewed = await api(owner).post(`/leases/${oldId}/renew`, {});
  expect(renewed.status).toBe(201);
  const renewalId: string = renewed.body.lease.id;
  const patched = await api(owner).patch(`/leases/${renewalId}`, { depositPaise: DEPOSIT });
  expect(patched.status).toBe(200);
  return { owner, priya, oldId, renewalId, depositInvoice, novemberId };
}

function activate(owner: string, leaseId: string) {
  return api(owner).post(`/leases/${leaseId}/activate`, {});
}

// The next activation stops for half a second once it holds every lock and has read the old
// lease.
function pauseActivation() {
  return pauseAfter(vi.mocked(readMoveOut), realReads.readMoveOut);
}

async function transfersOut(leaseId: string): Promise<number> {
  return prisma.depositTransaction.count({
    where: { type: 'TRANSFER_OUT', deposit: { leaseId } },
  });
}

describe('races', () => {
  it('R-ren2: a double click activates once and moves the deposit once', async () => {
    const { owner, oldId, renewalId } = await setup();
    const read = pauseActivation();

    const first = track(activate(owner, renewalId));
    await read;
    const second = track(activate(owner, renewalId));
    const [a, b] = [await first.promise, await second.promise];

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    // The renewal's own status, re-read under its lock, not the old lease's.
    expect(refused.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a DRAFT lease can be activated.',
    });
    expect(await transfersOut(oldId)).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_ACTIVATED' } })).toBe(1);
    await expectLedgerConsistent(oldId);
    await expectLedgerConsistent(renewalId);
    await expectTransferConsistent(oldId, renewalId);
  });

  it('R-renpay: a deposit payment waits for the activation, then finds its invoice closed', async () => {
    const { owner, priya, oldId, renewalId, depositInvoice } = await setup();
    const read = pauseActivation();

    const activation = track(activate(owner, renewalId));
    await read;
    const payment = track(
      api(owner).post(`/invoices/${depositInvoice}/payments`, {
        method: 'CASH',
        amountPaise: 4_000_000,
        paidOn: '2026-11-20',
        payerTenantId: priya,
        requestId: randomUUID(),
      }),
    );
    const [activated, paid] = [await activation.promise, await payment.promise];

    // The ₹40,000 still owed moved to the renewal's top-up; the old invoice takes no more.
    expect([activated.status, paid.status]).toEqual([200, 409]);
    expect(paid.body.error.code).toBe('INVALID_STATUS');
    expect(activated.body.previousLease.moveOut.closedInvoice).toMatchObject({
      unpaidPaise: 4_000_000,
    });
    expect(activated.body.transfer.topUpInvoice.amountPaise).toBe(4_000_000);
    await expectLedgerConsistent(oldId);
    await expectLedgerConsistent(renewalId);
    await expectTransferConsistent(oldId, renewalId);
  });

  it('R-rencn: a credit note waits for the activation; its credit stays on the old lease', async () => {
    const { owner, oldId, renewalId, novemberId } = await setup({ held: DEPOSIT });
    const read = pauseActivation();

    const activation = track(activate(owner, renewalId));
    await read;
    const note = track(
      api(owner).post(`/invoices/${novemberId}/credit-notes`, {
        amountPaise: 500_000,
        reason: 'No water for five days',
      }),
    );
    const [activated, credited] = [await activation.promise, await note.promise];

    expect(activated.status).toBe(200);
    expect(credited.status, JSON.stringify(credited.body)).toBe(201);
    // Credit that appears after the switch stays where it was earned (decision 2): the old
    // lease's deposit is SETTLED, so it waits there to be refunded (27c).
    expect(activated.body.transfer.credit).toEqual({ carriedOverPaise: 0 });
    const leases = await prisma.lease.findMany({
      where: { id: { in: [oldId, renewalId] } },
      select: { creditBalancePaise: true },
      orderBy: { id: 'asc' }, // the old lease first (ids are in creation order)
    });
    expect(leases.map((lease) => lease.creditBalancePaise)).toEqual([500_000, 0]);
    await expectLedgerConsistent(oldId);
    await expectLedgerConsistent(renewalId);
    await expectTransferConsistent(oldId, renewalId);
  });

  it('R-renjob: the monthly job waits for the activation, then skips the ended lease', async () => {
    vi.setSystemTime(new Date('2026-12-01T06:30:00.000Z')); // 1 Dec: December is due
    const { owner, oldId, renewalId } = await setup();
    const read = pauseActivation();

    const activation = track(activate(owner, renewalId));
    await read;
    const job = track(runMonthlyBilling(new Date())); // lists the old lease while it's ACTIVE
    const [activated, run] = [await activation.promise, await job.promise];

    expect(activated.status).toBe(200);
    expect(run).toMatchObject({ created: 0, skipped: 1, failed: 0 });
    // December is billed once, to the renewal, at its rent; never to the old lease.
    const december = await prisma.invoice.findMany({
      where: { type: 'RENT', periodStart: fromDateOnly('2026-12-01') },
      select: { leaseId: true },
    });
    expect(december).toEqual([{ leaseId: renewalId }]);
    await expectLedgerConsistent(oldId);
    await expectLedgerConsistent(renewalId);
  });

  it('R-chainarch: an archive of a member on both leases queues behind a chain lock', async () => {
    const { owner, priya, oldId, renewalId } = await setup({ held: DEPOSIT });
    expect((await activate(owner, renewalId)).status).toBe(200);

    // A transaction that locks the chain as every two-lease path does (lockLeaseChain: from
    // piece 28c, the settlement of a renewed lease's deposit), paused once it holds the old
    // lease. Priya is on both leases, so her archive locks both FOR SHARE, in id order.
    const oldHeld = pauseAfter(vi.mocked(lockLeaseForUpdate), realLocks.lockLeaseForUpdate);
    const chain = track(
      prisma.$transaction(async (tx) => (await lockLeaseChain(tx, [oldId, renewalId])).length),
    );
    await oldHeld;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    const [locked, archived] = [await chain.promise, await archive.promise];

    // Locking in opposite orders would deadlock, and Postgres would abort one of them.
    expect(locked).toBe(2);
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED'); // the renewal is live
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    expect(tenant.archivedAt).toBeNull();
  });
});
