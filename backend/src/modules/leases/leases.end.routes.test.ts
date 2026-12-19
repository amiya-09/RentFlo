import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { allocateNumber } from '../../lib/counter.js';
import { fromDateOnly } from '../../lib/dates.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  createLease,
  flatsOnOneFloor,
  leaseBody,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';

// Piece 26b: POST /leases/:id/end and GET /leases/:id/end-preview, against the real app and
// test Postgres. The maths is in leases.moveOut.test.ts, the races in leases.end.races.test.ts.
//
// NOW is 01:30 on 17 Dec in India, while UTC is still on the 16th, so code that used the UTC
// day would refuse a move-out today. Rent is ₹31,000: ₹1,000 a day in a 31-day month.

const NOW = '2026-12-16T20:00:00.000Z';
const TODAY = '2026-12-17';
const RENT = 3_100_000;
const DEPOSIT = 6_000_000;

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../../lib/counter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/counter.js')>();
  return { ...actual, allocateNumber: vi.fn(actual.allocateNumber) };
});

beforeEach(() => {
  vi.mocked(allocateNumber).mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Helpers ──

// Priya's lease from 1 October 2026 on flat 101; flat 102 is empty.
async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId, otherFlatId] = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    status,
    [{ tenantId: priya, role: 'PRIMARY' }],
    { startDate: '2026-10-01', endDate: '2027-08-31', monthlyRentPaise: RENT, ...fixture },
  );
  return { owner, priya, leaseId, flatId: flatId!, otherFlatId: otherFlatId! };
}

function rent(
  leaseId: string,
  n: number,
  periodStart: string,
  periodEnd: string,
  more: Parameters<typeof addInvoice>[2] = {},
) {
  return addInvoice(leaseId, n, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: RENT,
    periodStart,
    periodEnd,
    ...more,
  });
}

// October and November, billed in full and paid.
async function paidMonths(leaseId: string) {
  await rent(leaseId, 910, '2026-10-01', '2026-10-31');
  await rent(leaseId, 911, '2026-11-01', '2026-11-30');
}

function end(token: string, leaseId: string, moveOutDate: string, more: object = {}) {
  return api(token).post(`/leases/${leaseId}/end`, { moveOutDate, ...more });
}

function preview(token: string, leaseId: string, moveOutDate: string) {
  return api(token).get(`/leases/${leaseId}/end-preview?moveOutDate=${moveOutDate}`);
}

function pay(token: string, invoiceId: string, payerTenantId: string, amountPaise: number) {
  return api(token).post(`/invoices/${invoiceId}/payments`, {
    method: 'CASH',
    amountPaise,
    paidOn: '2026-12-10',
    payerTenantId,
    requestId: randomUUID(),
  });
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

function dateError(message: string) {
  return { message: 'Validation failed', details: [{ path: ['moveOutDate'], message }] };
}

// ── The lease ──

describe('POST /leases/:id/end: the lease', () => {
  it('ends an ACTIVE lease: last day, moment, reason and note stored; audited', async () => {
    const { owner, leaseId, flatId } = await setup();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-31');

    const res = await end(owner, leaseId, TODAY, { note: '  Moved to Pune ' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['lease', 'moveOut', 'warnings']);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.lease).toMatchObject({
      status: 'ENDED',
      moveOutDate: TODAY, // the last billable day...
      endedAt: NOW, // ...and the moment it was recorded
      endReason: 'MOVED_OUT',
      endNote: 'Moved to Pune',
      allowedActions: ['RAISE_CHARGE', 'GENERATE_RENT'],
    });

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_ENDED' } });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'ACTIVE', moveOutDate: null, depositStatus: null },
      after: {
        status: 'ENDED',
        moveOutDate: TODAY,
        endedAt: NOW,
        endReason: 'MOVED_OUT',
        endNote: 'Moved to Pune',
        creditNoteIds: [res.body.moveOut.creditNotes[0].id],
        invoiceIds: [],
        closedInvoice: null,
      },
    });

    // The flat is vacant at once.
    const flat = await api(owner).get(`/flats/${flatId}`);
    expect(flat.body).toMatchObject({ occupied: false, currentLease: null });
  });

  it('ends a lease under notice on the noticed day, before it or after it', async () => {
    for (const [lastDay, warnings] of [
      ['2026-12-10', []],
      ['2026-12-05', ['MOVE_OUT_DIFFERS_FROM_NOTICE']],
      ['2026-12-15', ['MOVE_OUT_DIFFERS_FROM_NOTICE']],
    ] as const) {
      await prisma.$executeRaw`TRUNCATE "User", "Building", "Lease", "Counter" CASCADE`;
      const { owner, leaseId } = await setup('NOTICE', { moveOutDate: '2026-12-10' });
      await paidMonths(leaseId);
      const res = await end(owner, leaseId, lastDay);
      expect(res.status, lastDay).toBe(200);
      expect(res.body.lease.moveOutDate).toBe(lastDay);
      expect(res.body.warnings.map((w: { code: string }) => w.code)).toEqual(warnings);
      expect(res.body.lease.endNote).toBeNull();
    }
  });

  it('ends a holdover, past the term and without notice', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { endDate: '2026-11-30' });
    await paidMonths(leaseId);
    expect((await end(owner, leaseId, '2026-12-10')).status).toBe(200);
  });

  it('refuses a last day after today or before the start, at the field', async () => {
    const { owner, leaseId, otherFlatId } = await setup();
    const underNotice = await addLeaseWithRoster(otherFlatId, 'NOTICE', [], {
      moveOutDate: '2026-12-31',
    });
    const cases: [string, string, string][] = [
      [
        leaseId,
        '2026-12-18',
        `The last day can't be after today (${TODAY}). For a future move-out, record notice instead.`,
      ],
      [
        underNotice,
        '2026-12-31',
        `The last day can't be after today (${TODAY}). End the lease once they have left.`,
      ],
      [leaseId, '2026-09-30', "The last day can't be before the start date (2026-10-01)."],
    ];
    for (const [id, day, message] of cases) {
      // The preview refuses exactly as the end does, so the form hears it first.
      for (const res of [await preview(owner, id, day), await end(owner, id, day)]) {
        expect(res.status).toBe(400);
        expect(res.body.error).toEqual(dateError(message));
      }
    }
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_ENDED' } })).toBe(0);
  });

  it('refuses any lease that is not live, and an unknown one', async () => {
    const { owner, leaseId, otherFlatId } = await setup();
    const only = 'Only an ACTIVE lease or one under notice can be ended.';
    for (const [status, message] of [
      ['DRAFT', `This lease is DRAFT. ${only}`],
      ['CANCELLED', `This lease is CANCELLED. ${only}`],
      ['ENDED', 'This lease has already ended.'],
    ] as const) {
      const id = await addLeaseWithRoster(otherFlatId, status, []);
      for (const res of [await preview(owner, id, TODAY), await end(owner, id, TODAY)]) {
        expect(res.status, status).toBe(409);
        expect(res.body.error).toEqual({ code: 'INVALID_STATUS', message });
      }
    }
    for (const id of [randomUUID(), 'not-a-uuid']) {
      expect((await end(owner, id, TODAY)).status, id).toBe(404);
      expect((await preview(owner, id, TODAY)).status, id).toBe(404);
    }
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).status).toBe(
      'ACTIVE',
    );
  });

  it('refuses while a renewal draft is waiting; a cancelled one is no obstacle', async () => {
    const { owner, leaseId } = await setup('NOTICE', { moveOutDate: '2026-12-31' });
    const renewal = await api(owner).post(`/leases/${leaseId}/renew`, {});
    expect(renewal.status).toBe(201);
    for (const res of [await preview(owner, leaseId, TODAY), await end(owner, leaseId, TODAY)]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'RENEWAL_DRAFT_EXISTS',
        message:
          'This lease has a renewal draft from 2027-01-01. Cancel that draft before ending the lease.',
      });
    }
    await api(owner).post(`/leases/${renewal.body.lease.id}/cancel`, {});
    expect((await end(owner, leaseId, TODAY)).status).toBe(200);
  });

  it('refuses an unknown field, a missing date and an empty note', async () => {
    const { owner, leaseId } = await setup();
    for (const body of [
      {},
      { moveOutDate: TODAY, endReason: 'RENEWED' },
      { moveOutDate: TODAY, note: '  ' },
      { moveOutDate: '2026-02-30' },
    ]) {
      const res = await api(owner).post(`/leases/${leaseId}/end`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await api(owner).get(`/leases/${leaseId}/end-preview`)).status).toBe(400);
  });

  it('is Owner only', async () => {
    const { leaseId } = await setup();
    const tenant = await createUser({ email: 'tenant@example.com', role: 'TENANT' });
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await end(token, leaseId, TODAY)).status).toBe(403);
    expect((await preview(token, leaseId, TODAY)).status).toBe(403);
    expect((await request(app).post(`/api/v1/leases/${leaseId}/end`).send({})).status).toBe(401);
  });
});

// ── The final month ──

describe('POST /leases/:id/end: the final month', () => {
  it('credits the unused days of an unpaid month onto its own invoice', async () => {
    const { owner, leaseId } = await setup();
    await paidMonths(leaseId);
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-31', { status: 'ISSUED' });

    const res = await end(owner, leaseId, '2026-12-10');
    expect(res.body.moveOut).toEqual({
      creditNotes: [
        {
          id: expect.any(String),
          number: 'CN-2026-000001',
          invoiceId: december,
          amountPaise: 2_100_000,
          reason: 'Unused days after move-out on 2026-12-10 (21 of 31 days)',
        },
      ],
      invoices: [],
      closedInvoice: null,
      sweptPaise: 0,
    });
    // ₹10,000 is still owed for the ten days.
    expect(await stateOf(december)).toEqual(['PARTIALLY_PAID', 2_100_000]);
    expect(res.body.lease.invoiceSummary).toMatchObject({
      unpaidCount: 1,
      outstandingPaise: 1_000_000,
    });
    const row = await prisma.creditTransaction.findFirstOrThrow({ where: { type: 'CREDIT_NOTE' } });
    expect(row).toMatchObject({
      reason: 'Unused days after move-out on 2026-12-10 (21 of 31 days)',
      occurredOn: fromDateOnly(TODAY),
    });
    expect(await prisma.auditLog.count({ where: { action: 'CREDIT_NOTE_ISSUED' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  it('charges the days stayed past the notice', async () => {
    const { owner, leaseId } = await setup('NOTICE', { moveOutDate: '2026-12-10' });
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-10', { totalPaise: 1_000_000 });

    const res = await end(owner, leaseId, '2026-12-15');
    expect(res.body.moveOut.invoices).toEqual([
      { id: expect.any(String), type: 'CHARGE', month: '2026-12', amountPaise: 500_000 },
    ]);
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.body.moveOut.invoices[0].id },
      include: { lines: true },
    });
    expect(invoice).toMatchObject({ type: 'CHARGE', status: 'ISSUED', totalPaise: 500_000 });
    expect(invoice.lines).toMatchObject([
      {
        kind: 'OTHER',
        description: 'Rent for 11 to 15 Dec 2026 (5 of 31 days)',
        amountPaise: 500_000,
      },
    ]);
  });

  it('bills the last month when the job has not yet, prorated to the last day', async () => {
    const { owner, leaseId } = await setup();
    await paidMonths(leaseId);
    const res = await end(owner, leaseId, '2026-12-10');
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.body.moveOut.invoices[0].id },
    });
    expect(invoice).toMatchObject({
      type: 'RENT',
      totalPaise: 1_000_000,
      periodStart: fromDateOnly('2026-12-01'),
      periodEnd: fromDateOnly('2026-12-10'),
      daysBilled: 10,
    });
  });

  it('takes the credit note number before the invoice number (the Counter`s key order)', async () => {
    // Both kinds in one end: November was billed to a notice they stayed past, and December
    // in full.
    const { owner, leaseId } = await setup('NOTICE', { moveOutDate: '2026-11-20' });
    await rent(leaseId, 910, '2026-10-01', '2026-10-31');
    await rent(leaseId, 911, '2026-11-01', '2026-11-20', { totalPaise: 2_066_667 });
    await rent(leaseId, 912, '2026-12-01', '2026-12-31');
    const res = await end(owner, leaseId, '2026-12-05');
    expect(res.body.moveOut.creditNotes).toHaveLength(1);
    expect(res.body.moveOut.invoices).toHaveLength(1);
    expect(vi.mocked(allocateNumber).mock.calls.map(([, kind]) => kind)).toEqual([
      'CREDIT_NOTE',
      'INVOICE',
    ]);
    // The credit for December paid the charge for November; the rest became the settlement.
    expect(res.body.lease.invoiceSummary.unpaidCount).toBe(0);
    expect(res.body.moveOut.sweptPaise).toBe(2_600_000 - 1_033_333);
    await expectLedgerConsistent(leaseId);
  });
});

// ── The deposit and the credit ──

describe('POST /leases/:id/end: the deposit and leftover credit', () => {
  it('moves a HELD deposit into settlement, with the leftover credit', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-31');
    await addInvoice(leaseId, 901, { type: 'DEPOSIT', status: 'PAID', totalPaise: DEPOSIT });

    const res = await end(owner, leaseId, '2026-12-10');
    expect(res.body.moveOut).toMatchObject({ closedInvoice: null, sweptPaise: 2_100_000 });
    expect(res.body.lease).toMatchObject({
      creditBalancePaise: 0,
      deposit: { status: 'IN_SETTLEMENT', balancePaise: DEPOSIT + 2_100_000 },
    });
    const out = await prisma.creditTransaction.findFirstOrThrow({
      where: { type: 'SETTLEMENT_TRANSFER' },
    });
    const into = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'CREDIT_TRANSFER' },
    });
    expect([out.amountPaise, into.amountPaise]).toEqual([-2_100_000, 2_100_000]);
    // Both ledger rows are named in the one audit entry (SPEC rule 8).
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_ENDED' } });
    expect(audit).toMatchObject({
      before: { depositStatus: 'HELD', depositBalancePaise: DEPOSIT },
      after: {
        deposit: {
          depositId: res.body.lease.deposit.id,
          status: 'IN_SETTLEMENT',
          balancePaise: DEPOSIT + 2_100_000,
          sweep: {
            amountPaise: 2_100_000,
            creditTransactionId: out.id,
            depositTransactionId: into.id,
          },
        },
      },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('stops collecting a part-paid deposit: its invoice is CLOSED, what was paid is settled', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-17', { totalPaise: 1_700_000 });
    const invoiceId = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: DEPOSIT,
      paidPaise: 2_000_000,
    });

    const res = await end(owner, leaseId, TODAY);
    const closedInvoice = { id: invoiceId, number: 'INV-2026-000901', unpaidPaise: 4_000_000 };
    expect(res.body.moveOut.closedInvoice).toEqual(closedInvoice);
    expect(res.body.lease.deposit).toMatchObject({
      status: 'IN_SETTLEMENT',
      balancePaise: 2_000_000,
    });
    expect(await stateOf(invoiceId)).toEqual(['CLOSED', 2_000_000]);

    // Nobody owes the rest: not in the totals, not overdue, nothing to do on its page.
    expect(res.body.lease.invoiceSummary).toMatchObject({ unpaidCount: 0, outstandingPaise: 0 });
    const page = await api(owner).get(`/invoices/${invoiceId}`);
    expect(page.body.invoice).toMatchObject({
      status: 'CLOSED',
      closedAt: NOW,
      overdue: false,
      balancePaise: 0,
      availablePaise: 0,
      allowedActions: [],
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_ENDED' } });
    expect(audit).toMatchObject({ after: { closedInvoice } });
    await expectLedgerConsistent(leaseId);
  });

  it('settles at once a deposit nobody paid, so the tenant can be archived', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-17', { totalPaise: 1_700_000 });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(409);

    const res = await end(owner, leaseId, TODAY);
    expect(await stateOf(invoiceId)).toEqual(['CLOSED', 0]);
    expect(res.body.lease.deposit).toMatchObject({ status: 'SETTLED', balancePaise: 0 });
    expect(await prisma.deposit.findUnique({ where: { leaseId } })).toMatchObject({
      settledAt: new Date(NOW),
    });
    await expectLedgerConsistent(leaseId);

    // An ENDED lease, a CLOSED deposit invoice and a SETTLED ₹0 deposit: nothing left to block.
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);
  });

  it('creates a deposit only to settle leftover credit, with no invoice', async () => {
    const { owner, leaseId, otherFlatId } = await setup();
    await paidMonths(leaseId);
    await rent(leaseId, 912, '2026-12-01', '2026-12-31');
    const res = await end(owner, leaseId, '2026-12-10');
    expect(res.body.lease.deposit).toEqual({
      id: expect.any(String),
      status: 'IN_SETTLEMENT',
      balancePaise: 2_100_000,
      requiredPaise: 0,
      invoiceId: null,
    });
    await expectLedgerConsistent(leaseId);

    // No deposit and no credit: no row at all.
    const plain = await addLeaseWithRoster(otherFlatId, 'ACTIVE', [], {
      startDate: '2026-12-01',
      monthlyRentPaise: RENT,
      endDate: '2027-10-31',
    });
    expect((await end(owner, plain, TODAY)).body.lease.deposit).toBeNull();
  });

  it('pays what is owed from waiting credit before sweeping the rest', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    await paidMonths(leaseId);
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-17', {
      status: 'ISSUED',
      totalPaise: 1_700_000,
      dueDate: '2026-12-01',
    });
    const deposit = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    // Waiting beside unpaid invoices, as a reversed credit payment leaves it.
    await addCredit(leaseId, 8_000_000);

    const res = await end(owner, leaseId, TODAY);
    expect(await stateOf(december)).toEqual(['PAID', 1_700_000]);
    // The deposit was still open when the credit reached it, so it's collected, not refused.
    expect(await stateOf(deposit)).toEqual(['PAID', DEPOSIT]);
    expect(res.body.moveOut).toMatchObject({ closedInvoice: null, sweptPaise: 300_000 });
    expect(res.body.lease.deposit).toMatchObject({
      status: 'IN_SETTLEMENT',
      balancePaise: DEPOSIT + 300_000,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_ENDED' } });
    expect(audit).toMatchObject({
      after: {
        creditApplied: [
          { invoiceId: december, amountPaise: 1_700_000 },
          { invoiceId: deposit, amountPaise: DEPOSIT },
        ],
      },
    });
    await expectLedgerConsistent(leaseId);
  });
});

// ── Money on a lease in settlement ──

// Piece 30b. The messages are in payments.pending.test.ts.
describe('ending a lease while a tenant is paying online', () => {
  it('refuses, preview too, while its deposit invoice is being paid; allows it once that failed', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    await paidMonths(leaseId);
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-31');
    const depositInvoice = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: DEPOSIT,
      paidPaise: 2_000_000,
    });
    const audits = await prisma.auditLog.count();
    const refusal = (message: string) => ({ code: 'PAYMENT_IN_PROGRESS', message });

    await addPendingPayment(depositInvoice, 1_000_000); // Priya, the primary tenant
    const one = refusal(
      "Priya Sharma's online payment of ₹10,000 on INV-2026-000901 is in progress. End the lease once it has finished.",
    );
    const shown = await preview(owner, leaseId, TODAY);
    expect([shown.status, shown.body.error]).toEqual([409, one]);
    const refused = await end(owner, leaseId, TODAY);
    expect([refused.status, refused.body.error]).toEqual([409, one]);

    // Two at once: both named, in the order they started.
    await addPendingPayment(depositInvoice, 500_000, rahul);
    expect((await end(owner, leaseId, TODAY)).body.error).toEqual(
      refusal(
        'Online payments are in progress on INV-2026-000901: ₹10,000 by Priya Sharma and ₹5,000 by Rahul Verma. End the lease once they have finished.',
      ),
    );
    // A mistake in the form is reported first: the Owner can fix it now.
    const future = await end(owner, leaseId, '2026-12-18');
    expect([future.status, future.body.error.details[0].path]).toEqual([400, ['moveOutDate']]);

    // Nothing was written: no end, no credit note for December, no number taken.
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    expect([lease.status, lease.moveOutDate, lease.creditBalancePaise]).toEqual([
      'ACTIVE',
      null,
      0,
    ]);
    expect(await stateOf(depositInvoice)).toEqual(['PARTIALLY_PAID', 2_000_000]);
    expect(await stateOf(december)).toEqual(['PAID', RENT]);
    expect(await prisma.auditLog.count()).toBe(audits);
    expect(await prisma.counter.count()).toBe(0);

    // A failed payment protects nothing: if its money arrives after all, it becomes credit.
    await prisma.payment.updateMany({ where: { status: 'PENDING' }, data: { status: 'FAILED' } });
    expect((await preview(owner, leaseId, TODAY)).status).toBe(200);
    const ended = await end(owner, leaseId, TODAY);
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    // ₹14,000 credited for 18 to 31 December (already paid) goes to the freed deposit invoice.
    expect(await stateOf(depositInvoice)).toEqual(['CLOSED', 3_400_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('a pending rent payment doesn`t block: that invoice stays payable after the end', async () => {
    const { owner, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    await paidMonths(leaseId);
    await addInvoice(leaseId, 901, { type: 'DEPOSIT', status: 'PAID', totalPaise: DEPOSIT });
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-31', { status: 'ISSUED' });
    const paymentId = await addPendingPayment(december, RENT);

    expect((await preview(owner, leaseId, '2026-12-05')).status).toBe(200);
    const res = await end(owner, leaseId, '2026-12-05');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 6 to 31 December: ₹26,000. December is reserved by the payment, so the credit can't go
    // there. It joins the deposit, which covers December if the payment fails.
    expect(res.body.moveOut).toMatchObject({
      creditNotes: [{ amountPaise: 2_600_000 }],
      sweptPaise: 2_600_000,
    });
    expect(res.body.lease.deposit).toMatchObject({
      status: 'IN_SETTLEMENT',
      balancePaise: 8_600_000,
    });
    expect(await stateOf(december)).toEqual(['ISSUED', 0]);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment.status).toBe('PENDING');
    await expectLedgerConsistent(leaseId);
  });
});

describe('a lease whose deposit is being settled', () => {
  async function ended() {
    const base = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const { owner, leaseId } = base;
    await paidMonths(leaseId);
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-17', {
      status: 'ISSUED',
      totalPaise: 1_700_000,
    });
    const deposit = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: DEPOSIT,
      paidPaise: 2_000_000,
    });
    expect((await end(owner, leaseId, TODAY)).status).toBe(200);
    return { ...base, december, deposit };
  }

  it('still takes a credit note, a charge and a payment on its other invoices', async () => {
    const { owner, priya, leaseId, december } = await ended();
    const note = await api(owner).post(`/invoices/${december}/credit-notes`, {
      amountPaise: 200_000,
      reason: 'Broken lift',
    });
    expect(note.status).toBe(201);
    const paid = await pay(owner, december, priya, 1_500_000);
    expect(paid.status).toBe(201);
    expect(await stateOf(december)).toEqual(['PAID', 1_700_000]);
    const charge = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Broken window', amountPaise: 90_000 }],
    });
    expect(charge.status).toBe(201);
    // And taking a wrong payment back.
    const reversed = await api(owner).post(`/payments/${paid.body.payment.id}/reverse`, {
      reason: 'Typo',
    });
    expect(reversed.status).toBe(200);
    expect(await stateOf(december)).toEqual(['PARTIALLY_PAID', 200_000]);
  });

  it('refuses a payment on the closed deposit invoice, saying what to do instead', async () => {
    const { owner, priya, deposit } = await ended();
    const res = await pay(owner, deposit, priya, 1_000_000);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "INV-2026-000901 was closed when the lease ended, so it can't take a payment. Record the money on another invoice of this lease, or raise a charge for damages.",
    });
    expect(await stateOf(deposit)).toEqual(['CLOSED', 2_000_000]);
  });

  it('takes back a wrong deposit payment; the closed deposit invoice stays closed', async () => {
    const { owner, deposit } = await ended();
    const { closedAt } = await prisma.invoice.findUniqueOrThrow({ where: { id: deposit } });
    const payment = await prisma.payment.findFirstOrThrow({ where: { invoiceId: deposit } });
    vi.setSystemTime(new Date(new Date(NOW).getTime() + 5 * 60 * 1000)); // later, within the token
    const res = await api(owner).post(`/payments/${payment.id}/reverse`, { reason: 'Typo' });
    expect(res.status).toBe(200);
    // Not owed again: nobody collects a deposit once the lease has ended.
    expect(await stateOf(deposit)).toEqual(['CLOSED', 0]);
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: deposit } })).toMatchObject({
      closedAt,
    });
    expect(await prisma.deposit.findFirstOrThrow()).toMatchObject({
      status: 'IN_SETTLEMENT',
      balancePaise: 0,
    });
  });

  it('an unpaid deposit invoice left open is skipped by credit, not a refusal', async () => {
    const { owner, december, deposit } = await ended();
    // Can't happen through the API: a row as if ending hadn't closed it. Due first, so credit
    // would reach it before December.
    await prisma.invoice.update({
      where: { id: deposit },
      data: { status: 'PARTIALLY_PAID', closedAt: null, dueDate: fromDateOnly('2026-10-05') },
    });
    await prisma.invoice.update({
      where: { id: december },
      data: { status: 'ISSUED' },
    });
    // On a paid month, so the credit goes looking for the oldest unpaid invoice.
    const october = await prisma.invoice.findFirstOrThrow({ where: { number: 'INV-2026-000910' } });
    const res = await api(owner).post(`/invoices/${october.id}/credit-notes`, {
      amountPaise: 300_000,
      reason: 'No water',
    });
    expect(res.status).toBe(201);
    expect(res.body.credit.applied).toMatchObject([{ invoiceId: december, amountPaise: 300_000 }]);
    expect(await stateOf(deposit)).toEqual(['PARTIALLY_PAID', 2_000_000]);
  });
});

// ── Preview, list, and the whole story ──

describe('GET /leases/:id/end-preview', () => {
  it('shows what the end then does, and writes nothing', async () => {
    const { owner, leaseId } = await setup('NOTICE', {
      moveOutDate: '2026-11-20',
      depositPaise: DEPOSIT,
    });
    await rent(leaseId, 910, '2026-10-01', '2026-10-31');
    await rent(leaseId, 911, '2026-11-01', '2026-11-20', { totalPaise: 2_066_667 });
    const december = await rent(leaseId, 912, '2026-12-01', '2026-12-31');
    const deposit = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: 'PARTIALLY_PAID',
      totalPaise: DEPOSIT,
      paidPaise: 2_000_000,
      dueDate: '2026-12-30',
    });
    const before = await prisma.auditLog.count();

    const shown = await preview(owner, leaseId, '2026-12-05');
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({
      creditNotes: [
        {
          invoiceId: december,
          number: 'INV-2026-000912',
          month: '2026-12',
          amountPaise: 2_600_000,
          alreadyCreditedPaise: 0,
          reason: 'Unused days after move-out on 2026-12-05 (26 of 31 days)',
        },
      ],
      newInvoices: [
        {
          type: 'CHARGE',
          month: '2026-11',
          description: 'Rent for 21 to 30 Nov 2026 (10 of 30 days)',
          amountPaise: 1_033_333,
        },
      ],
      depositInvoiceToClose: { id: deposit, number: 'INV-2026-000901', unpaidPaise: 4_000_000 },
      deposit: { status: 'PENDING', balancePaise: 2_000_000, requiredPaise: DEPOSIT },
      creditBalancePaise: 0,
      warnings: [
        {
          code: 'MOVE_OUT_DIFFERS_FROM_NOTICE',
          message:
            'Notice was for 2026-11-20; the last day is 2026-12-05. Rent is settled to the last day.',
        },
      ],
    });
    expect(await prisma.auditLog.count()).toBe(before);
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).status).toBe(
      'NOTICE',
    );

    const { body } = await end(owner, leaseId, '2026-12-05');
    const amounts = (rows: { amountPaise: number }[]) => rows.map((row) => row.amountPaise);
    expect(amounts(body.moveOut.creditNotes)).toEqual(amounts(shown.body.creditNotes));
    expect(amounts(body.moveOut.invoices)).toEqual(amounts(shown.body.newInvoices));
    expect(body.warnings).toEqual(shown.body.warnings);
  });
});

describe('GET /leases?needsEnding', () => {
  it('lists leases under notice whose last day has passed in India', async () => {
    const owner = await ownerToken();
    const flats = await flatsOnOneFloor(owner, 4);
    const add = (i: number, status: LeaseStatus, moveOutDate?: string) =>
      addLeaseWithRoster(flats[i]!, status, [], {
        endDate: '2026-12-01',
        ...(moveOutDate ? { moveOutDate } : {}),
      });
    const passed = await add(0, 'NOTICE', '2026-12-16');
    const lastDay = await add(1, 'NOTICE', TODAY); // still in the flat today
    const holdover = await add(2, 'ACTIVE');
    const over = await add(3, 'ENDED', '2026-12-10');
    const list = async (query: string) => {
      const res = await api(owner).get(`/leases?${query}`);
      expect(res.status).toBe(200);
      return res.body.items.map((item: { id: string }) => item.id);
    };
    expect(await list('needsEnding=true')).toEqual([passed]);
    expect(await list('needsEnding=false')).toEqual([lastDay, holdover, over]);
    expect((await api(owner).get('/leases?needsEnding=yes')).status).toBe(400);
  });
});

describe('the whole story', () => {
  it('activate, pay, notice, stay on, end, then the next tenant moves in the same day', async () => {
    vi.setSystemTime(new Date('2026-12-01T06:30:00.000Z'));
    let owner = await ownerToken();
    // An access token lasts 15 minutes, so each new day needs a new one.
    const goTo = async (now: string) => {
      vi.setSystemTime(new Date(now));
      const { id } = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
      owner = await signAccessToken({ userId: id, role: 'OWNER' });
    };
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const terms = { startDate: '2026-12-01', endDate: '2027-10-31', monthlyRentPaise: RENT };
    const first = (await createLease(owner, leaseBody(flatId!, priya, terms))).body.lease.id;
    const activated = await api(owner).post(`/leases/${first}/activate`, {});
    expect(activated.status).toBe(200);
    await goTo('2026-12-10T06:30:00.000Z');
    for (const invoice of activated.body.lease.invoices) {
      expect((await pay(owner, invoice.id, priya, invoice.totalPaise)).status).toBe(201);
    }
    const notice = await api(owner).post(`/leases/${first}/notice`, { moveOutDate: '2026-12-12' });
    expect(notice.status).toBe(200);

    await goTo(NOW); // the 17th: five days past the notice
    const next = (
      await createLease(owner, leaseBody(flatId!, rahul, { ...terms, startDate: TODAY }))
    ).body.lease.id;
    const tooSoon = await api(owner).post(`/leases/${next}/activate`, {});
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body.error.message).toBe(
      'Flat 101 already has a live lease (NOTICE, from 2026-12-01). End that lease first if the tenants have left, or cancel this draft.',
    );

    const ended = await end(owner, first, '2026-12-16');
    expect(ended.body.moveOut).toMatchObject({ sweptPaise: 1_500_000 }); // 15 unused days
    expect(ended.body.lease.deposit).toMatchObject({
      status: 'IN_SETTLEMENT',
      balancePaise: 5_000_000 + 1_500_000,
    });
    expect((await api(owner).post(`/leases/${next}/activate`, {})).status).toBe(200);
    await expectLedgerConsistent(first);
  });
});
