import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvoiceStatus, LeaseStatus } from '../../../generated/prisma/enums.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  expectTransferConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 28b: POST /leases/:id/activate on a renewal draft, and GET /leases/:id/activate-preview.
// NOW is 12:00 on 20 Nov 2026 in India. Priya's lease on flat 101 runs 1 to 30 Nov 2026 at
// ₹31,000 with a ₹60,000 deposit; she renews from 1 Dec at ₹33,000. Activating ends her
// lease on 30 Nov (RENEWED) and moves its deposit and credit to the renewal.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = '2026-11-20T06:30:00.000Z';
const RENT = 3_100_000;
const NEW_RENT = 3_300_000;
const DEPOSIT = 6_000_000;

beforeEach(() => {
  fakeMailer.reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Scenario {
  startDate?: string; // the old lease's
  status?: LeaseStatus;
  moveOutDate?: string; // its notice date, when under notice
  depositPaise?: number; // the old lease's agreed deposit
  held?: number; // how much of it was collected
  renewalDeposit?: number;
  november?: InvoiceStatus | null; // November's rent on the old lease; null: not billed
  novemberTotal?: number;
  novemberEnd?: string;
  renewalStart?: string; // changed on the draft after renewing
  roommate?: boolean; // Rahul joins on the renewal
}

function depositStatus(paid: number, total: number): InvoiceStatus {
  return paid === total ? 'PAID' : paid === 0 ? 'ISSUED' : 'PARTIALLY_PAID';
}

async function setup({
  startDate = '2026-11-01',
  status = 'ACTIVE',
  moveOutDate,
  depositPaise = DEPOSIT,
  held = depositPaise,
  renewalDeposit = DEPOSIT,
  november = 'PAID',
  novemberTotal = RENT,
  novemberEnd = '2026-11-30',
  renewalStart,
  roommate = false,
}: Scenario = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  const oldId = await addLeaseWithRoster(flatId!, status, [{ tenantId: priya, role: 'PRIMARY' }], {
    startDate,
    endDate: '2026-11-30',
    monthlyRentPaise: RENT,
    depositPaise,
    ...(moveOutDate === undefined ? {} : { moveOutDate }),
  });
  const depositInvoice =
    depositPaise === 0
      ? null
      : await addInvoice(oldId, 901, {
          type: 'DEPOSIT',
          status: depositStatus(held, depositPaise),
          totalPaise: depositPaise,
          paidPaise: held,
          issueDate: '2026-01-01',
          dueDate: '2026-01-05',
        });
  const novemberId =
    november === null
      ? null
      : await addInvoice(oldId, 911, {
          type: 'RENT',
          status: november,
          totalPaise: novemberTotal,
          periodStart: '2026-11-01',
          periodEnd: novemberEnd,
          issueDate: '2026-11-01',
          dueDate: '2026-11-05',
        });

  const renewed = await api(owner).post(`/leases/${oldId}/renew`, {});
  expect(renewed.status).toBe(201);
  const renewalId: string = renewed.body.lease.id;
  const patched = await api(owner).patch(`/leases/${renewalId}`, {
    monthlyRentPaise: NEW_RENT,
    depositPaise: renewalDeposit,
    ...(renewalStart === undefined ? {} : { startDate: renewalStart }),
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  if (roommate) {
    const roster = await api(owner).put(`/leases/${renewalId}/tenants`, {
      primaryTenantId: priya,
      coTenantIds: [rahul],
    });
    expect(roster.status).toBe(200);
  }
  return { owner, flatId: flatId!, priya, rahul, oldId, renewalId, depositInvoice, novemberId };
}

function activate(owner: string, leaseId: string) {
  return api(owner).post(`/leases/${leaseId}/activate`, {});
}

function preview(owner: string, leaseId: string) {
  return api(owner).get(`/leases/${leaseId}/activate-preview`);
}

async function expectConsistent(oldId: string, renewalId: string): Promise<void> {
  await expectLedgerConsistent(oldId);
  await expectLedgerConsistent(renewalId);
  await expectTransferConsistent(oldId, renewalId);
}

function depositOf(leaseId: string) {
  return prisma.deposit.findUnique({
    where: { leaseId },
    select: { status: true, balancePaise: true, invoiceId: true, settledAt: true },
  });
}

function creditRows(leaseId: string) {
  return prisma.creditTransaction.findMany({
    where: { leaseId },
    select: { type: true, amountPaise: true, reason: true },
    orderBy: { id: 'asc' },
  });
}

// Each part of the split, for a deposit that moves `held` into a renewal needing `required`.
function split(held: number, required: number) {
  return {
    carriedOverPaise: held,
    requiredPaise: required,
    intoDepositPaise: Math.min(held, required),
    billedPaise: Math.max(0, required - held),
    toCreditPaise: Math.max(0, held - required),
  };
}

// ₹4,000 more paid on November, which is already paid: all of it waits on the old lease as
// credit (nothing there is unpaid).
async function overpayNovember(owner: string, priya: string, novemberId: string | null) {
  const res = await api(owner).post(`/invoices/${novemberId}/payments`, {
    method: 'CASH',
    amountPaise: 400_000,
    paidOn: '2026-11-18',
    payerTenantId: priya,
    requestId: randomUUID(),
  });
  expect(res.status).toBe(201);
}

describe('POST /leases/:id/activate on a renewal', () => {
  it('ends the old lease on the day before, and moves the whole deposit across', async () => {
    const { owner, oldId, renewalId } = await setup();

    const res = await activate(owner, renewalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      previousLease: {
        id: oldId,
        moveOut: { creditNotes: [], invoices: [], closedInvoice: null },
      },
      transfer: {
        deposit: split(DEPOSIT, DEPOSIT),
        credit: { carriedOverPaise: 0 },
        topUpInvoice: null,
      },
      warnings: [],
    });
    expect(res.body.lease).toMatchObject({
      status: 'ACTIVE',
      activatedAt: NOW,
      activatableFrom: null,
      deposit: { status: 'HELD', balancePaise: DEPOSIT, requiredPaise: DEPOSIT, invoiceId: null },
      previousLease: {
        id: oldId,
        status: 'ENDED',
        startDate: '2026-11-01',
        moveOutDate: '2026-11-30',
        endReason: 'RENEWED',
      },
    });

    const old = await prisma.lease.findUniqueOrThrow({ where: { id: oldId } });
    expect(old).toMatchObject({
      status: 'ENDED',
      moveOutDate: fromDateOnly('2026-11-30'),
      endReason: 'RENEWED',
      endNote: 'Renewed: the renewal starts on 2026-12-01',
      endedAt: new Date(NOW),
    });
    expect(await depositOf(oldId)).toMatchObject({
      status: 'SETTLED',
      balancePaise: 0,
      settledAt: new Date(NOW),
    });
    const oldDeposit = await prisma.deposit.findUniqueOrThrow({ where: { leaseId: oldId } });
    const view = await api(owner).get(`/deposits/${oldDeposit.id}`);
    expect(view.body.deposit.outcome).toBe('TRANSFERRED');

    // No documents: November was billed and paid in full, and December is the job's.
    expect(await prisma.counter.count()).toBe(0);
    expect(await prisma.invoice.count({ where: { leaseId: renewalId } })).toBe(0);
    await expectConsistent(oldId, renewalId);
  });

  it('records both leases in the audit log, each with its own ledger rows', async () => {
    const { owner, oldId, renewalId } = await setup();
    expect((await activate(owner, renewalId)).status).toBe(200);

    const ended = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LEASE_ENDED' } });
    expect(ended).toMatchObject({ entityType: 'LEASE', entityId: oldId });
    expect(ended.before).toEqual({
      status: 'ACTIVE',
      moveOutDate: null,
      depositStatus: 'HELD',
      depositBalancePaise: DEPOSIT,
    });
    const out = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'TRANSFER_OUT' },
    });
    expect(ended.after).toMatchObject({
      status: 'ENDED',
      moveOutDate: '2026-11-30',
      endReason: 'RENEWED',
      renewalId,
      creditNoteIds: [],
      invoiceIds: [],
      closedInvoice: null,
      creditApplied: [],
      deposit: {
        transfer: { depositTransactionId: out.id, amountPaise: -DEPOSIT, balancePaise: 0 },
      },
      creditTransfer: null,
    });

    const activated = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'LEASE_ACTIVATED' },
    });
    expect(activated.entityId).toBe(renewalId);
    expect(activated.after).toMatchObject({
      status: 'ACTIVE',
      depositInvoiceId: null,
      rentInvoiceId: null,
      renewal: {
        previousLeaseId: oldId,
        depositCarriedOverPaise: DEPOSIT,
        creditCarriedOverPaise: 0,
        topUpInvoiceId: null,
      },
    });
  });

  it('bills a higher deposit as a top-up, which collects into the renewal deposit', async () => {
    const { owner, priya, oldId, renewalId } = await setup({ renewalDeposit: 6_600_000 });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    const topUp = res.body.transfer.topUpInvoice;
    expect(topUp).toEqual({
      id: expect.any(String),
      number: 'INV-2026-000001',
      amountPaise: 600_000,
    });
    const lines = await prisma.invoiceLine.findMany({ where: { invoiceId: topUp.id } });
    expect(lines.map((line) => [line.kind, line.description, line.amountPaise])).toEqual([
      ['DEPOSIT', 'Security deposit (₹60,000 carried over from the previous lease)', 600_000],
    ]);
    expect(await depositOf(renewalId)).toMatchObject({
      status: 'PENDING',
      balancePaise: DEPOSIT,
      invoiceId: topUp.id,
    });
    await expectConsistent(oldId, renewalId);

    const paid = await api(owner).post(`/invoices/${topUp.id}/payments`, {
      method: 'UPI_DIRECT',
      amountPaise: 600_000,
      paidOn: '2026-11-20',
      payerTenantId: priya,
      requestId: randomUUID(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await depositOf(renewalId)).toMatchObject({ status: 'HELD', balancePaise: 6_600_000 });
    await expectConsistent(oldId, renewalId);
  });

  it('tops up what the old lease never collected too: required − held, not new − old', async () => {
    const { owner, oldId, renewalId, depositInvoice } = await setup({
      held: 2_000_000,
      renewalDeposit: 6_600_000,
    });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.previousLease.moveOut.closedInvoice).toEqual({
      id: depositInvoice,
      number: 'INV-2026-000901',
      unpaidPaise: 4_000_000,
    });
    expect(res.body.transfer.deposit).toEqual(split(2_000_000, 6_600_000));
    expect(res.body.transfer.topUpInvoice.amountPaise).toBe(4_600_000);
    const closed = await prisma.invoice.findUniqueOrThrow({ where: { id: depositInvoice! } });
    expect([closed.status, closed.paidPaise]).toEqual(['CLOSED', 2_000_000]);
    expect(await depositOf(renewalId)).toMatchObject({
      status: 'PENDING',
      balancePaise: 2_000_000,
    });
    await expectConsistent(oldId, renewalId);
  });

  it('turns a deposit above the new amount into credit on the renewal, not a refund', async () => {
    const { owner, oldId, renewalId } = await setup({ renewalDeposit: 5_000_000 });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.deposit).toEqual(split(DEPOSIT, 5_000_000));
    expect(await depositOf(renewalId)).toMatchObject({ status: 'HELD', balancePaise: 5_000_000 });
    expect(await creditRows(renewalId)).toEqual([
      {
        type: 'TRANSFER_IN',
        amountPaise: 1_000_000,
        reason: 'Deposit from the previous lease above the new ₹50,000',
      },
    ]);
    // Nothing to pay yet (December is the job's), so the credit waits for it.
    expect(res.body.lease.creditBalancePaise).toBe(1_000_000);
    await expectConsistent(oldId, renewalId);
  });

  it('a renewal with no deposit gets all of the old one as credit, and no Deposit row', async () => {
    const { owner, oldId, renewalId } = await setup({ renewalDeposit: 0 });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.deposit).toEqual(split(DEPOSIT, 0));
    expect(await depositOf(renewalId)).toBeNull();
    expect(res.body.lease.creditBalancePaise).toBe(DEPOSIT);
    await expectConsistent(oldId, renewalId);
  });

  it('bills the whole deposit when the old lease had none', async () => {
    const { owner, oldId, renewalId } = await setup({ depositPaise: 0, renewalDeposit: 5_000_000 });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.deposit).toEqual(split(0, 5_000_000));
    const lines = await prisma.invoiceLine.findMany({
      where: { invoiceId: res.body.transfer.topUpInvoice.id },
    });
    expect(lines.map((line) => line.description)).toEqual(['Security deposit']);
    expect(await depositOf(oldId)).toBeNull();
    expect(await depositOf(renewalId)).toMatchObject({ status: 'PENDING', balancePaise: 0 });
    await expectConsistent(oldId, renewalId);
  });

  it('moves credit waiting on the old lease', async () => {
    const { owner, priya, oldId, renewalId, novemberId } = await setup();
    // ₹2,000 paid on November, already paid: all of it becomes credit.
    const extra = await api(owner).post(`/invoices/${novemberId}/payments`, {
      method: 'CASH',
      amountPaise: 200_000,
      paidOn: '2026-11-18',
      payerTenantId: priya,
      requestId: randomUUID(),
    });
    expect(extra.status).toBe(201);

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 200_000 });
    expect((await creditRows(oldId)).map((row) => [row.type, row.amountPaise])).toEqual([
      ['OVERPAYMENT', 200_000],
      ['TRANSFER_OUT', -200_000],
    ]);
    expect(await creditRows(renewalId)).toEqual([
      { type: 'TRANSFER_IN', amountPaise: 200_000, reason: 'Credit from the previous lease' },
    ]);
    await expectConsistent(oldId, renewalId);
  });

  it('moved credit pays the top-up, into the renewal deposit that already exists', async () => {
    const { owner, priya, oldId, renewalId, novemberId } = await setup({
      renewalDeposit: 6_600_000,
    });
    await overpayNovember(owner, priya, novemberId);

    const res = await activate(owner, renewalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 400_000 });
    // The ₹6,000 top-up is issued after the credit arrived, so its issue applies it: ₹4,000
    // paid by credit and collected into the renewal deposit (₹64,000 of ₹66,000: PENDING).
    const topUp = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.body.transfer.topUpInvoice.id },
      include: { payments: true },
    });
    expect([topUp.status, topUp.paidPaise]).toEqual(['PARTIALLY_PAID', 400_000]);
    expect(topUp.payments.map((p) => [p.method, p.amountPaise])).toEqual([['CREDIT', 400_000]]);
    expect(await depositOf(renewalId)).toMatchObject({
      status: 'PENDING',
      balancePaise: 6_400_000,
      invoiceId: topUp.id,
    });
    expect(res.body.lease.creditBalancePaise).toBe(0);
    await expectConsistent(oldId, renewalId);
  });

  it('first lets waiting credit pay what the old lease owes; only the rest moves', async () => {
    const { owner, priya, oldId, renewalId, depositInvoice, novemberId } = await setup({
      november: 'ISSUED',
    });
    // ₹5,000 more paid on the deposit (already paid) becomes credit, which pays November...
    const extra = await api(owner).post(`/invoices/${depositInvoice}/payments`, {
      method: 'CASH',
      amountPaise: 500_000,
      paidOn: '2026-11-18',
      payerTenantId: priya,
      requestId: randomUUID(),
    });
    expect(extra.status).toBe(201);
    // ...and reversing that CREDIT payment leaves the credit waiting beside November (25c).
    const byCredit = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: novemberId!, method: 'CREDIT' },
    });
    const reversed = await api(owner).post(`/payments/${byCredit.id}/reverse`, {
      reason: 'Applied before the tenants asked',
    });
    expect(reversed.status).toBe(200);
    await expectLedgerConsistent(oldId, { creditWaits: true });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 0 });
    const november = await prisma.invoice.findUniqueOrThrow({ where: { id: novemberId! } });
    expect([november.status, november.paidPaise]).toEqual(['PARTIALLY_PAID', 500_000]);
    await expectConsistent(oldId, renewalId);
  });

  it('bills a current month the job missed, on the old lease, before it ends', async () => {
    const { owner, oldId, renewalId } = await setup({ november: null });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.previousLease.moveOut.invoices).toEqual([
      { id: expect.any(String), type: 'RENT', month: '2026-11', amountPaise: RENT },
    ]);
    const november = await prisma.invoice.findFirstOrThrow({
      where: { leaseId: oldId },
      orderBy: { id: 'desc' },
    });
    expect([november.type, november.status, november.totalPaise]).toEqual(['RENT', 'ISSUED', RENT]);
    // Still owed on the old lease (decision 3: the renewal's final settlement will cover it).
    await expectConsistent(oldId, renewalId);
  });

  it('charges the days after a notice the tenants stayed past, and says so', async () => {
    const { owner, oldId, renewalId } = await setup({
      status: 'NOTICE',
      moveOutDate: '2026-11-15',
      novemberTotal: 1_550_000,
      novemberEnd: '2026-11-15',
      renewalStart: '2026-12-01', // renew sets the day after the notice; moved to 1 Dec
    });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.previousLease.moveOut.invoices).toEqual([
      { id: expect.any(String), type: 'CHARGE', month: '2026-11', amountPaise: 1_550_000 },
    ]);
    const lines = await prisma.invoiceLine.findMany({
      where: { invoiceId: res.body.previousLease.moveOut.invoices[0].id },
    });
    expect(lines.map((line) => line.description)).toEqual([
      'Rent for 16 to 30 Nov 2026 (15 of 30 days)',
    ]);
    expect(res.body.warnings).toEqual([
      {
        code: 'MOVE_OUT_DIFFERS_FROM_NOTICE',
        message:
          'Notice was for 2026-11-15; the last day is 2026-11-30. Rent is settled to the last day.',
      },
    ]);
    await expectConsistent(oldId, renewalId);
  });

  it('adds a renewal roommate and invites them after the commit', async () => {
    const { owner, priya, rahul, renewalId } = await setup({ roommate: true });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.invites).toEqual([
      { tenantId: priya, name: 'Priya Sharma', result: 'SENT' },
      { tenantId: rahul, name: 'Rahul Verma', result: 'SENT' },
    ]);
    expect(fakeMailer.sent.map((mail) => mail.to).sort()).toEqual([
      'priya@example.com',
      'rahul@example.com',
    ]);
  });

  it('links the old lease to its now active renewal', async () => {
    const { owner, oldId, renewalId } = await setup();
    expect((await activate(owner, renewalId)).status).toBe(200);

    const old = (await api(owner).get(`/leases/${oldId}`)).body.lease;
    expect(old).toMatchObject({
      status: 'ENDED',
      endReason: 'RENEWED',
      renewedBy: { id: renewalId, status: 'ACTIVE', startDate: '2026-12-01' },
      creditBalancePaise: 0,
      deposit: { status: 'SETTLED', balancePaise: 0 },
      allowedActions: ['RAISE_CHARGE', 'GENERATE_RENT'],
    });
  });
});

describe('a renewal activated after its start (holdover)', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z')); // the job billed December already
  });

  async function holdover(december: InvoiceStatus, scenarioOptions: Scenario = {}) {
    const scenario = await setup(scenarioOptions);
    const decemberId = await addInvoice(scenario.oldId, 912, {
      type: 'RENT',
      status: december,
      totalPaise: RENT,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      issueDate: '2026-12-01',
      dueDate: '2026-12-05',
    });
    return { ...scenario, decemberId };
  }

  it("credits the old lease's December in full and carries the credit to the renewal's rent", async () => {
    const { owner, oldId, renewalId, decemberId } = await holdover('PAID');

    const res = await activate(owner, renewalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.previousLease.moveOut.creditNotes).toEqual([
      {
        id: expect.any(String),
        number: 'CN-2026-000001',
        invoiceId: decemberId,
        amountPaise: RENT,
        reason: 'Unused days after move-out on 2026-11-30 (31 of 31 days)',
      },
    ]);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: RENT });
    // The renewal's December, ₹33,000, paid ₹31,000 by the credit that moved.
    const rent = await prisma.invoice.findFirstOrThrow({ where: { leaseId: renewalId } });
    expect([rent.number, rent.totalPaise, rent.paidPaise, rent.status]).toEqual([
      'INV-2026-000001',
      NEW_RENT,
      RENT,
      'PARTIALLY_PAID',
    ]);
    expect(res.body.lease.creditBalancePaise).toBe(0);
    await expectConsistent(oldId, renewalId);
  });

  it('moved credit pays the top-up first, then the renewal December, in issue order', async () => {
    const { owner, priya, oldId, renewalId, novemberId } = await holdover('PAID', {
      renewalDeposit: 6_600_000,
    });
    await overpayNovember(owner, priya, novemberId);

    const res = await activate(owner, renewalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // ₹4,000 waiting + ₹31,000 from crediting December = ₹35,000 moved.
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 3_500_000 });
    const invoices = await prisma.invoice.findMany({
      where: { leaseId: renewalId },
      orderBy: { id: 'asc' },
    });
    expect(invoices.map((i) => [i.type, i.totalPaise, i.paidPaise, i.status])).toEqual([
      ['DEPOSIT', 600_000, 600_000, 'PAID'],
      ['RENT', NEW_RENT, 2_900_000, 'PARTIALLY_PAID'],
    ]);
    expect(await depositOf(renewalId)).toMatchObject({ status: 'HELD', balancePaise: 6_600_000 });
    expect(res.body.lease.creditBalancePaise).toBe(0);
    await expectConsistent(oldId, renewalId);
  });

  it('an unpaid December is paid by its own credit note, so nothing moves', async () => {
    const { owner, oldId, renewalId, decemberId } = await holdover('ISSUED');

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 0 });
    const december = await prisma.invoice.findUniqueOrThrow({ where: { id: decemberId } });
    expect([december.status, december.paidPaise]).toEqual(['PAID', RENT]);
    const rent = await prisma.invoice.findFirstOrThrow({ where: { leaseId: renewalId } });
    expect([rent.totalPaise, rent.status]).toEqual([NEW_RENT, 'ISSUED']);
    await expectConsistent(oldId, renewalId);
  });

  it('warns about months between the renewal start and now, as for any backdated lease', async () => {
    const { owner, oldId, renewalId } = await setup({
      startDate: '2026-10-01',
      renewalStart: '2026-11-01',
    });

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toContainEqual({
      code: 'BACKDATED_START',
      message:
        'This lease started on 2026-11-01. Only December 2026 was billed now; generate November 2026 from the lease page.',
    });
    // November, billed to the old lease, is credited in full: the renewal owns that month now.
    expect(res.body.previousLease.moveOut.creditNotes).toHaveLength(1);
    await expectConsistent(oldId, renewalId);
  });
});

describe('when a renewal can be activated', () => {
  it('from the 1st of the month of the old lease’s last day, and not a day before', async () => {
    // 23:55 on 30 Nov in India, then six minutes later: a bigger jump would expire the test's
    // 15-minute login.
    vi.setSystemTime(new Date('2026-11-30T18:25:00.000Z'));
    const { owner, oldId, renewalId } = await setup({ renewalStart: '2026-12-02' });
    const draft = (await api(owner).get(`/leases/${renewalId}`)).body.lease;
    expect(draft.activatableFrom).toBe('2026-12-01');
    expect(draft.allowedActions).toEqual(['UPDATE', 'REPLACE_TENANTS', 'CANCEL']);

    const early = await activate(owner, renewalId);
    expect(early.status).toBe(409);
    const message =
      "This renewal starts on 2026-12-02. It can be activated from 2026-12-01, the first day of the month the current lease's last day (2026-12-01) falls in.";
    expect(early.body.error).toEqual({
      code: 'RENEWAL_NOT_DUE',
      message,
      details: [{ path: ['startDate'], message }],
    });
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: oldId } })).status).toBe('ACTIVE');
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_ACTIVATED' } })).toBe(0);

    vi.setSystemTime(new Date('2026-11-30T18:31:00.000Z')); // 00:01 on 1 Dec in India
    const onTime = (await api(owner).get(`/leases/${renewalId}`)).body.lease;
    expect(onTime.allowedActions).toContain('ACTIVATE');
    expect((await activate(owner, renewalId)).status).toBe(200);
  });

  it('only while the lease it renews is live', async () => {
    const { owner, oldId, renewalId } = await setup();
    // `end` refuses while the draft exists, so the lease is ended behind the API's back.
    await prisma.lease.update({
      where: { id: oldId },
      data: {
        status: 'ENDED',
        moveOutDate: fromDateOnly('2026-11-30'),
        endedAt: new Date(),
        endReason: 'MOVED_OUT',
      },
    });
    const draft = (await api(owner).get(`/leases/${renewalId}`)).body.lease;
    expect(draft.allowedActions).not.toContain('ACTIVATE');

    const res = await activate(owner, renewalId);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "The lease this renews ended on 2026-11-30, so there's nothing to renew. Cancel this draft and create a new lease.",
    });
    expect((await preview(owner, renewalId)).body.error.code).toBe('INVALID_STATUS');
  });
});

// Piece 30b.
describe('activating a renewal while a tenant is paying online', () => {
  it('refuses, preview too, while the old lease`s deposit invoice is being paid', async () => {
    const { owner, oldId, renewalId, depositInvoice } = await setup({ held: 2_000_000 });
    await addPendingPayment(depositInvoice!, 1_000_000);
    const audits = await prisma.auditLog.count();
    const refusal = {
      code: 'PAYMENT_IN_PROGRESS',
      message:
        "Priya Sharma's online payment of ₹10,000 on INV-2026-000901 is in progress. Activate the renewal once it has finished.",
    };

    const shown = await preview(owner, renewalId);
    expect([shown.status, shown.body.error]).toEqual([409, refusal]);
    const refused = await activate(owner, renewalId);
    expect([refused.status, refused.body.error]).toEqual([409, refusal]);
    const statusOf = async (id: string) =>
      (await prisma.lease.findUniqueOrThrow({ where: { id } })).status;
    expect([await statusOf(oldId), await statusOf(renewalId)]).toEqual(['ACTIVE', 'DRAFT']);
    expect(await depositOf(oldId)).toMatchObject({ status: 'PENDING', balancePaise: 2_000_000 });
    expect(await prisma.auditLog.count()).toBe(audits);

    await prisma.payment.updateMany({ where: { status: 'PENDING' }, data: { status: 'FAILED' } });
    expect((await preview(owner, renewalId)).status).toBe(200);
    expect((await activate(owner, renewalId)).status).toBe(200);
    expect(await depositOf(oldId)).toMatchObject({ status: 'SETTLED', balancePaise: 0 });
    await expectConsistent(oldId, renewalId);
  });

  it('a pending rent payment doesn`t block: waiting credit moves, the rent stays payable', async () => {
    const { owner, oldId, renewalId, novemberId } = await setup({ november: 'ISSUED' });
    await addPendingPayment(novemberId!, RENT);
    await addCredit(oldId, 400_000); // all of November is reserved, so it waits

    const shown = await preview(owner, renewalId);
    expect([shown.status, shown.body.credit]).toEqual([200, { carriedOverPaise: 400_000 }]);
    const res = await activate(owner, renewalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.transfer.credit).toEqual({ carriedOverPaise: 400_000 });
    const november = await prisma.invoice.findUniqueOrThrow({ where: { id: novemberId! } });
    expect([november.status, november.paidPaise]).toEqual(['ISSUED', 0]);
    await expectConsistent(oldId, renewalId);
  });
});

describe('GET /leases/:id/activate-preview', () => {
  // The preview and the activation must agree: the form shows one and then does the other.
  async function expectPreviewMatches(owner: string, renewalId: string) {
    const seen = await preview(owner, renewalId);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(await prisma.counter.count(), 'a preview writes nothing').toBe(0);
    const done = await activate(owner, renewalId);
    expect(done.status).toBe(200);
    const { moveOut } = done.body.previousLease;
    expect(seen.body.deposit).toEqual(done.body.transfer.deposit);
    expect(seen.body.credit).toEqual(done.body.transfer.credit);
    expect(seen.body.warnings).toEqual(done.body.warnings);
    const notes = (rows: { invoiceId: string; amountPaise: number; reason: string }[]) =>
      rows.map(({ invoiceId, amountPaise, reason }) => ({ invoiceId, amountPaise, reason }));
    expect(notes(seen.body.previousLease.creditNotes)).toEqual(notes(moveOut.creditNotes));
    const invoices = (rows: { type: string; month: string; amountPaise: number }[]) =>
      rows.map(({ type, month, amountPaise }) => ({ type, month, amountPaise }));
    expect(invoices(seen.body.previousLease.newInvoices)).toEqual(invoices(moveOut.invoices));
    return seen.body;
  }

  it('shows what activation will do: a higher deposit', async () => {
    const { owner, oldId, renewalId } = await setup({ renewalDeposit: 6_600_000 });
    const body = await expectPreviewMatches(owner, renewalId);
    expect(body).toEqual({
      previousLease: {
        id: oldId,
        lastDay: '2026-11-30',
        creditNotes: [],
        newInvoices: [],
        depositInvoiceToClose: null,
      },
      deposit: split(DEPOSIT, 6_600_000),
      credit: { carriedOverPaise: 0 },
      rent: null, // December is billed by the job on the 1st
      warnings: [],
    });
  });

  it('a part-collected deposit, a missed month and a notice they stayed past', async () => {
    const { owner, renewalId } = await setup({
      status: 'NOTICE',
      moveOutDate: '2026-11-15',
      held: 2_000_000,
      november: null,
      renewalStart: '2026-12-01',
      renewalDeposit: 5_000_000,
    });
    const body = await expectPreviewMatches(owner, renewalId);
    expect(body.previousLease.depositInvoiceToClose).toMatchObject({ unpaidPaise: 4_000_000 });
  });

  it('a holdover, where credit notes give credit that moves', async () => {
    vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
    const { owner, oldId, renewalId } = await setup({ held: 5_000_000 });
    await addInvoice(oldId, 912, {
      type: 'RENT',
      status: 'PAID',
      totalPaise: RENT,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      issueDate: '2026-12-01',
      dueDate: '2026-12-05',
    });
    // December's ₹31,000 credit first pays the ₹10,000 still owed on the old deposit.
    const body = await expectPreviewMatches(owner, renewalId);
    expect(body.deposit).toEqual(split(DEPOSIT, DEPOSIT));
    expect(body.credit).toEqual({ carriedOverPaise: 2_100_000 });
    expect(body.rent).toEqual({ month: '2026-12', amountPaise: NEW_RENT });
  });

  it('for a first lease: nothing ends, and the whole deposit is billed', async () => {
    const { owner, flatId, priya, oldId } = await setup();
    await prisma.lease.update({
      where: { id: oldId },
      data: {
        status: 'ENDED',
        moveOutDate: fromDateOnly('2026-11-30'),
        endedAt: new Date(),
        endReason: 'MOVED_OUT',
      },
    });
    const draft = await api(owner).post('/leases', {
      flatId,
      primaryTenantId: priya,
      startDate: '2026-11-21',
      endDate: '2027-09-30',
      monthlyRentPaise: RENT,
      depositPaise: DEPOSIT,
    });
    expect(draft.status).toBe(201);
    const res = await preview(owner, draft.body.lease.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      previousLease: null,
      deposit: split(0, DEPOSIT),
      credit: { carriedOverPaise: 0 },
      rent: { month: '2026-11', amountPaise: 1_033_333 }, // 10 of 30 days
      warnings: [],
    });
  });

  it('refuses what activation would refuse first: not a draft, too early, unknown', async () => {
    const { owner, oldId, renewalId } = await setup({ renewalStart: '2026-12-02' });
    expect((await preview(owner, oldId)).body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a DRAFT lease can be activated.',
    });
    expect((await preview(owner, renewalId)).body.error.code).toBe('RENEWAL_NOT_DUE');
    expect((await preview(owner, randomUUID())).status).toBe(404);
  });
});
