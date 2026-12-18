import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  fieldError,
  flatsOnOneFloor,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 27b: the settlement screen, deductions and settling, against the real app and test
// Postgres. Every lease is ended through the API, so the deposit is in the state endLease
// really leaves it in. The rules on their own are in deposits.rules.test.ts, the races in
// deposits.races.test.ts.
//
// NOW is 12:00 on 17 Dec in India. Priya's lease began on 1 November; December is billed to the
// 17th (₹17,000), so ending today credits nothing by itself.

const TODAY = '2026-12-17';
const DEPOSIT = 6_000_000;
const DECEMBER = 1_700_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

interface Scenario {
  depositPaid?: number; // of ₹60,000
  decemberPaid?: boolean;
}

async function setup({ depositPaid = DEPOSIT, decemberPaid = false }: Scenario = {}) {
  const owner = await ownerToken();
  const [flatId, otherFlatId] = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-11-01',
      endDate: '2027-09-30',
      monthlyRentPaise: 3_100_000,
      depositPaise: DEPOSIT,
    },
  );
  const november = await addInvoice(leaseId, 911, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: 3_100_000,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
  });
  const december = await addInvoice(leaseId, 912, {
    type: 'RENT',
    status: decemberPaid ? 'PAID' : 'ISSUED',
    totalPaise: DECEMBER,
    periodStart: '2026-12-01',
    periodEnd: TODAY,
  });
  const depositInvoice = await addInvoice(leaseId, 901, {
    type: 'DEPOSIT',
    status: depositPaid === DEPOSIT ? 'PAID' : depositPaid === 0 ? 'ISSUED' : 'PARTIALLY_PAID',
    totalPaise: DEPOSIT,
    paidPaise: depositPaid,
  });
  const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });

  const ok = async (status: number, path: string, body: object = {}) => {
    const res = await api(owner).post(path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  };
  return {
    owner,
    priya,
    leaseId,
    otherFlatId: otherFlatId!,
    depositId,
    november,
    december,
    depositInvoice,
    end: () => ok(200, `/leases/${leaseId}/end`, { moveOutDate: TODAY }),
    // A CHARGE invoice for damages, issued through the API. Returns its id.
    charge: async (amountPaise: number, description = 'Repainting the bedroom') => {
      const body = await ok(201, '/invoices', {
        leaseId,
        lines: [{ kind: 'OTHER', description, amountPaise }],
      });
      return body.invoice.id as string;
    },
    deduct: (invoiceId: string, amountPaise: number, requestId: string = randomUUID()) =>
      api(owner).post(`/deposits/${depositId}/deductions`, { invoiceId, amountPaise, requestId }),
    settle: () => api(owner).post(`/deposits/${depositId}/settle`, {}),
    screen: async () => {
      const res = await api(owner).get(`/deposits/${depositId}`);
      expect(res.status).toBe(200);
      return res.body.deposit;
    },
    reverse: (paymentId: string) =>
      api(owner).post(`/payments/${paymentId}/reverse`, { reason: 'Deducted by mistake' }),
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function creditOn(leaseId: string): Promise<number> {
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
  return lease.creditBalancePaise;
}

// Credit left waiting by a reversal (the one way credit can wait beside a deposit being
// settled). Before the end, ₹5,000 of credit pays a ₹5,000 charge; after it, that CREDIT
// payment is reversed: the charge is owed again and the credit waits on the lease.
async function chargePaidByCredit(s: Setup): Promise<string> {
  await addCredit(s.leaseId, 500_000);
  return s.charge(500_000, 'Lost key');
}

async function reverseCreditOn(s: Setup, invoiceId: string): Promise<void> {
  const payment = await prisma.payment.findFirstOrThrow({
    where: { invoiceId, method: 'CREDIT', status: 'SUCCEEDED' },
  });
  expect((await s.reverse(payment.id)).status).toBe(200);
  expect(await creditOn(s.leaseId)).toBe(500_000);
}

// ── The settlement screen ──

describe('GET /deposits/:id: the settlement screen', () => {
  it('shows what is held, what the lease owes with a proposal for each, and what is due back', async () => {
    const s = await setup();
    await s.end();
    const painting = await s.charge(400_000);

    const screen = await s.screen();
    expect(screen).toMatchObject({
      id: s.depositId,
      status: 'IN_SETTLEMENT',
      requiredPaise: DEPOSIT,
      balancePaise: DEPOSIT,
      waitingCreditPaise: 0,
      settledAt: null,
      lease: { id: s.leaseId, status: 'ENDED', moveOutDate: TODAY },
      flat: { number: '101' },
      primaryTenant: { id: s.priya, name: 'Priya Sharma' },
      tenants: [{ id: s.priya, name: 'Priya Sharma', role: 'PRIMARY' }],
      depositInvoice: { id: s.depositInvoice, number: 'INV-2026-000901', status: 'PAID' },
      settlement: {
        unpaid: [
          {
            invoiceId: s.december,
            number: 'INV-2026-000912',
            type: 'RENT',
            dueDate: '2026-12-05',
            duePaise: DECEMBER,
            fromCreditPaise: 0,
            proposedPaise: DECEMBER,
          },
          {
            invoiceId: painting,
            type: 'CHARGE',
            description: 'Repainting the bedroom',
            duePaise: 400_000,
            fromCreditPaise: 0,
            proposedPaise: 400_000,
          },
        ],
        unpaidPaise: 2_100_000,
        refundDuePaise: 3_900_000,
        shortfallPaise: 0,
      },
      totals: {
        collectedPaise: DEPOSIT,
        transferredPaise: 0,
        creditPaise: 0,
        deductedPaise: 0,
        refundedPaise: 0,
        releasedPaise: 0,
      },
      outcome: null,
      allowedActions: ['DEDUCT', 'REFUND'], // what's due back can be refunded already
    });
    expect(screen.statement).toEqual([
      expect.objectContaining({
        type: 'COLLECTION',
        amountPaise: DEPOSIT,
        balanceAfterPaise: DEPOSIT,
        invoice: { id: s.depositInvoice, number: 'INV-2026-000901', type: 'DEPOSIT' },
        payment: expect.objectContaining({ method: 'CASH', status: 'SUCCEEDED' }),
        allowedActions: [],
      }),
    ]);
  });

  it('a deposit too small: the oldest invoice is proposed first, the rest is a shortfall', async () => {
    const s = await setup({ depositPaid: 1_000_000 });
    await s.end();
    await s.charge(400_000);

    const { settlement } = await s.screen();
    expect(settlement.unpaid.map((row: { proposedPaise: number }) => row.proposedPaise)).toEqual([
      1_000_000, 0,
    ]);
    expect(settlement).toMatchObject({ refundDuePaise: 0, shortfallPaise: 1_100_000 });
  });

  it('before the lease ends there is nothing to settle and nothing to do', async () => {
    const s = await setup();
    expect(await s.screen()).toMatchObject({
      status: 'HELD',
      settlement: null,
      outcome: null,
      allowedActions: [],
    });
  });

  it('an unknown deposit is a 404; Owner only', async () => {
    const s = await setup();
    const unknown = await api(s.owner).get(`/deposits/${randomUUID()}`);
    expect([unknown.status, unknown.body.error.message]).toEqual([404, 'Deposit not found']);
    expect((await api(s.owner).get('/deposits/not-a-uuid')).status).toBe(404);
    const tenant = await createUser({ email: 'tenant@example.com', role: 'TENANT' });
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await api(token).get(`/deposits/${s.depositId}`)).status).toBe(403);
    expect((await api(token).post(`/deposits/${s.depositId}/settle`, {})).status).toBe(403);
    expect((await request(app).get('/api/v1/deposits')).status).toBe(401);
  });
});

describe('GET /deposits', () => {
  it('lists deposits oldest first, filtered by status, a page at a time', async () => {
    const s = await setup();
    const other = await addLeaseWithRoster(
      s.otherFlatId,
      'ACTIVE',
      [{ tenantId: s.priya, role: 'PRIMARY' }],
      { depositPaise: 100_000 },
    );
    await addInvoice(other, 902, { type: 'DEPOSIT', totalPaise: 100_000 });
    await s.end();

    const all = await api(s.owner).get('/deposits?limit=1');
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(1);
    expect(all.body.items[0]).toMatchObject({ id: s.depositId, lease: { id: s.leaseId } });
    const next = await api(s.owner).get(`/deposits?limit=1&cursor=${all.body.nextCursor}`);
    expect(next.body).toMatchObject({ items: [{ status: 'PENDING' }], nextCursor: null });

    const settling = await api(s.owner).get('/deposits?status=IN_SETTLEMENT');
    expect(settling.body.items).toEqual([
      expect.objectContaining({
        id: s.depositId,
        balancePaise: DEPOSIT,
        flat: expect.objectContaining({ number: '101' }),
        building: expect.objectContaining({ name: expect.any(String) }),
        primaryTenant: { id: s.priya, name: 'Priya Sharma' },
      }),
    ]);
    expect((await api(s.owner).get('/deposits?status=GONE')).status).toBe(400);
  });
});

// ── Deductions ──

describe('POST /deposits/:id/deductions', () => {
  it('pays an invoice from the deposit: a payment with no receipt and a DEDUCTION row; audited', async () => {
    const s = await setup();
    await s.end();

    const res = await s.deduct(s.december, DECEMBER);
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(res.body.payment).toMatchObject({
      method: 'DEPOSIT_ADJUSTMENT',
      status: 'SUCCEEDED',
      amountPaise: DECEMBER,
      appliedPaise: DECEMBER,
      paidOn: TODAY,
      receiptNumber: null, // no money arrived
      payer: null,
      allowedActions: ['REVERSE'],
      invoice: { id: s.december },
    });
    expect(res.body.deposit).toMatchObject({
      balancePaise: DEPOSIT - DECEMBER,
      settlement: { unpaid: [], refundDuePaise: DEPOSIT - DECEMBER },
      totals: { deductedPaise: DECEMBER },
      allowedActions: ['REFUND'],
    });
    expect(res.body.deposit.statement[1]).toMatchObject({
      type: 'DEDUCTION',
      amountPaise: -DECEMBER,
      balanceAfterPaise: DEPOSIT - DECEMBER,
      occurredOn: TODAY,
      invoice: { id: s.december, number: 'INV-2026-000912', type: 'RENT' },
      payment: { id: res.body.payment.id, method: 'DEPOSIT_ADJUSTMENT' },
      allowedActions: ['REVERSE'],
    });
    expect(await stateOf(s.december)).toEqual(['PAID', DECEMBER]);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DEPOSIT_TRANSACTION_CREATED' },
    });
    const row = await prisma.depositTransaction.findFirstOrThrow({ where: { type: 'DEDUCTION' } });
    expect(audit).toMatchObject({
      entityType: 'DEPOSIT',
      entityId: s.depositId,
      before: { balancePaise: DEPOSIT },
      after: {
        type: 'DEDUCTION',
        invoiceNumber: 'INV-2026-000912',
        paymentId: res.body.payment.id,
        deduction: {
          depositId: s.depositId,
          depositTransactionId: row.id,
          amountPaise: -DECEMBER,
          balancePaise: DEPOSIT - DECEMBER,
        },
        creditApplied: [],
        creditSweep: null,
      },
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('may pay part of an invoice, and a newer invoice before the oldest', async () => {
    const s = await setup();
    await s.end();
    const painting = await s.charge(400_000);

    expect((await s.deduct(painting, 150_000)).status).toBe(201); // the tenant disputes the rest
    expect(await stateOf(painting)).toEqual(['PARTIALLY_PAID', 150_000]);
    expect(await stateOf(s.december)).toEqual(['ISSUED', 0]);
    const { settlement } = await s.screen();
    expect(settlement.unpaid).toEqual([
      expect.objectContaining({ invoiceId: s.december, proposedPaise: DECEMBER }),
      expect.objectContaining({ invoiceId: painting, duePaise: 250_000, proposedPaise: 250_000 }),
    ]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a retry returns the first deduction; the same requestId on anything else is refused', async () => {
    const s = await setup();
    await s.end();
    const requestId = randomUUID();

    const first = await s.deduct(s.december, 500_000, requestId);
    const again = await s.deduct(s.december, 500_000, requestId);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toMatchObject({ created: false, payment: { id: first.body.payment.id } });

    const refused = {
      message: 'Validation failed',
      details: [
        {
          path: ['requestId'],
          message:
            'This request was already used for something else. Reload the form and try again.',
        },
      ],
    };
    const other = await s.deduct(s.december, 400_000, requestId);
    expect([other.status, other.body.error]).toEqual([400, refused]);
    // An offline payment's requestId is "something else" too: it's one index for both.
    const offlineRequest = randomUUID();
    await prisma.payment.updateMany({
      where: { invoiceId: s.november },
      data: { requestId: offlineRequest },
    });
    const reused = await s.deduct(s.december, 500_000, offlineRequest);
    expect([reused.status, reused.body.error]).toEqual([400, refused]);

    expect(await prisma.depositTransaction.count({ where: { type: 'DEDUCTION' } })).toBe(1);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT - 500_000]);
  });

  it('refuses more than the deposit holds or the invoice needs, at the field', async () => {
    const s = await setup({ depositPaid: 1_000_000 });
    await s.end();

    const both = await s.deduct(s.december, 1_800_000);
    expect(both.status).toBe(400);
    expect(both.body.error.details).toEqual([
      { path: ['amountPaise'], message: 'INV-2026-000912 has ₹17,000 left to pay.' },
      { path: ['amountPaise'], message: 'The deposit has ₹10,000 left.' },
    ]);
    const deposit = await s.deduct(s.december, 1_000_001);
    expect(deposit.body.error.details).toEqual([
      { path: ['amountPaise'], message: 'The deposit has ₹10,000 left.' },
    ]);
    expect((await s.deduct(s.december, 1_000_000)).status).toBe(201); // exactly all of it
    await expectLedgerConsistent(s.leaseId);
  });

  it('refuses an invoice that is unknown, another lease`s, the deposit`s own, paid or void', async () => {
    const s = await setup();
    const elsewhere = await addLeaseWithRoster(s.otherFlatId, 'ACTIVE', []);
    const foreign = await addInvoice(elsewhere, 950);
    const voided = await addInvoice(s.leaseId, 951, { status: 'VOID' });
    await s.end();

    const unknown = await s.deduct(randomUUID(), 100);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.details[0].path).toEqual(['invoiceId']);
    const other = await s.deduct(foreign, 100);
    expect([other.status, other.body.error.details]).toEqual([
      400,
      [{ path: ['invoiceId'], message: 'INV-2026-000950 is an invoice of another lease.' }],
    ]);
    const cases: [string, string][] = [
      [s.depositInvoice, "INV-2026-000901 is the deposit invoice: the deposit can't pay itself."],
      [s.november, "INV-2026-000911 is PAID, so there's nothing to deduct for it."],
      [voided, "INV-2026-000951 is VOID, so there's nothing to deduct for it."],
    ];
    for (const [invoiceId, message] of cases) {
      const res = await s.deduct(invoiceId, 100);
      expect(res.status, message).toBe(409);
      expect(res.body.error).toEqual(fieldError('INVALID_STATUS', message, ['invoiceId']));
    }
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
  });

  it('refuses before the lease has ended and once the deposit is settled', async () => {
    const s = await setup({ depositPaid: DECEMBER });
    const early = await s.deduct(s.december, 100);
    expect(early.status).toBe(409);
    expect(early.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: "This lease hasn't ended, so its deposit isn't being settled yet (it's PENDING).",
    });

    await s.end();
    expect((await s.deduct(s.december, DECEMBER)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    const late = await s.deduct(await s.charge(100), 100);
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe(
      'This deposit is SETTLED, so nothing more can be deducted from it.',
    );
  });

  it('validates the body: strict, a requestId, at least 1 paisa', async () => {
    const s = await setup();
    await s.end();
    const post = (body: object) => api(s.owner).post(`/deposits/${s.depositId}/deductions`, body);
    const good = { invoiceId: s.december, amountPaise: 100, requestId: randomUUID() };
    for (const body of [
      { ...good, reason: 'Damages' },
      { ...good, requestId: undefined },
      { ...good, amountPaise: 0 },
      { ...good, amountPaise: 1.5 },
    ]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await s.deduct(s.december, 100)).status).toBe(201);
    expect((await api(s.owner).post(`/deposits/${randomUUID()}/deductions`, good)).status).toBe(
      404,
    );
  });

  it('applies credit a reversal left waiting first, as the screen proposed', async () => {
    const s = await setup({ decemberPaid: true });
    const lostKey = await chargePaidByCredit(s);
    await s.end();
    const painting = await s.charge(400_000);
    await reverseCreditOn(s, lostKey);

    const screen = await s.screen();
    expect(screen.waitingCreditPaise).toBe(500_000);
    expect(screen.settlement.unpaid).toEqual([
      expect.objectContaining({ invoiceId: lostKey, fromCreditPaise: 500_000, proposedPaise: 0 }),
      expect.objectContaining({ invoiceId: painting, fromCreditPaise: 0, proposedPaise: 400_000 }),
    ]);

    const res = await s.deduct(painting, 400_000);
    expect(res.status).toBe(201);
    expect(await stateOf(lostKey)).toEqual(['PAID', 500_000]); // by the credit
    expect(await stateOf(painting)).toEqual(['PAID', 400_000]); // by the deposit
    expect(await creditOn(s.leaseId)).toBe(0);
    expect(res.body.deposit).toMatchObject({
      balancePaise: DEPOSIT - 400_000,
      waitingCreditPaise: 0,
      settlement: { unpaid: [], refundDuePaise: DEPOSIT - 400_000 },
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DEPOSIT_TRANSACTION_CREATED' },
    });
    expect(audit.after).toMatchObject({
      creditApplied: [{ invoiceId: lostKey, amountPaise: 500_000 }],
      creditSweep: null,
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('an invoice the waiting credit pays in full has nothing left to deduct; nothing changes', async () => {
    const s = await setup({ decemberPaid: true });
    const lostKey = await chargePaidByCredit(s);
    await s.end();
    await reverseCreditOn(s, lostKey);

    const res = await s.deduct(lostKey, 500_000);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual(
      fieldError(
        'INVALID_STATUS',
        "INV-2026-000001 was paid by credit that was waiting on the lease, so there's nothing left to deduct for it.",
        ['invoiceId'],
      ),
    );
    expect(await stateOf(lostKey)).toEqual(['ISSUED', 0]); // rolled back with the refusal
    expect(await creditOn(s.leaseId)).toBe(500_000);
    await expectLedgerConsistent(s.leaseId, { creditWaits: true });
  });
});

// ── Undoing a deduction ──

describe('undoing a deduction: POST /payments/:id/reverse', () => {
  it('gives the money back to the deposit; the invoice is owed again; audited', async () => {
    const s = await setup();
    await s.end();
    const { payment } = (await s.deduct(s.december, DECEMBER)).body;

    const res = await s.reverse(payment.id);
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({
      status: 'REVERSED',
      reversalReason: 'Deducted by mistake',
      allowedActions: [],
    });
    expect(res.body.credit).toEqual({
      changePaise: 0,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    expect(await stateOf(s.december)).toEqual(['ISSUED', 0]);
    const screen = await s.screen();
    expect(screen).toMatchObject({
      balancePaise: DEPOSIT,
      totals: { deductedPaise: 0 },
      settlement: { unpaid: [expect.objectContaining({ invoiceId: s.december })] },
    });
    expect(screen.statement.map((e: { type: string }) => e.type)).toEqual([
      'COLLECTION',
      'DEDUCTION',
      'DEDUCTION_REVERSAL',
    ]);
    expect(screen.statement[1].allowedActions).toEqual([]); // undone already
    expect(screen.statement[2]).toMatchObject({
      amountPaise: DECEMBER,
      reason: 'Deducted by mistake',
      balanceAfterPaise: DEPOSIT,
    });

    const back = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'DEDUCTION_REVERSAL' },
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_REVERSED' } });
    expect(audit.after).toMatchObject({
      method: 'DEPOSIT_ADJUSTMENT',
      deposit: null,
      deduction: {
        depositId: s.depositId,
        depositTransactionId: back.id,
        amountPaise: DECEMBER,
        balancePaise: DEPOSIT,
      },
    });

    // The Owner can then deduct it again, the right amount this time.
    expect((await s.deduct(s.december, 1_000_000)).status).toBe(201);
    await expectLedgerConsistent(s.leaseId);
  });

  it('leaves waiting credit where it is: the Owner is correcting the settlement', async () => {
    const s = await setup({ decemberPaid: true });
    const lostKey = await chargePaidByCredit(s);
    await s.end();
    const painting = await s.charge(400_000);
    const { payment } = (await s.deduct(painting, 400_000)).body;
    await reverseCreditOn(s, lostKey); // ₹5,000 of credit now waits on the lease

    const res = await s.reverse(payment.id);
    expect(res.status).toBe(200);
    expect(res.body.credit).toMatchObject({ applied: [], balancePaise: 500_000, sweptPaise: 0 });
    expect(await stateOf(painting)).toEqual(['ISSUED', 0]);
    expect(await stateOf(lostKey)).toEqual(['ISSUED', 0]);
    expect(await creditOn(s.leaseId)).toBe(500_000);
    expect(await s.screen()).toMatchObject({ balancePaise: DEPOSIT, waitingCreditPaise: 500_000 });
    await expectLedgerConsistent(s.leaseId, { creditWaits: true });
  });

  it('only while the deposit is being settled: the button goes, and the reversal is refused', async () => {
    const s = await setup({ depositPaid: DECEMBER });
    await s.end();
    const { payment } = (await s.deduct(s.december, DECEMBER)).body;
    expect((await s.settle()).status).toBe(200);

    const page = await api(s.owner).get(`/invoices/${s.december}`);
    expect(page.body.invoice.payments.at(-1)).toMatchObject({
      method: 'DEPOSIT_ADJUSTMENT',
      allowedActions: [],
    });
    const res = await s.reverse(payment.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: "This deposit is SETTLED, so its deductions can't be undone.",
    });
    expect(await stateOf(s.december)).toEqual(['PAID', DECEMBER]);
  });
});

// ── Settling ──

describe('POST /deposits/:id/settle', () => {
  it('settles once everything held is used: final, audited, nothing left to do', async () => {
    const s = await setup({ depositPaid: 2_100_000 });
    await s.end();
    const painting = await s.charge(400_000);
    await s.deduct(s.december, DECEMBER);
    expect((await s.screen()).allowedActions).toEqual(['DEDUCT']);
    await s.deduct(painting, 400_000);
    expect((await s.screen()).allowedActions).toEqual(['SETTLE']);

    const res = await s.settle();
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.deposit).toMatchObject({
      status: 'SETTLED',
      balancePaise: 0,
      settledAt: new Date().toISOString(),
      settlement: null,
      outcome: 'FORFEITED', // all of it paid what they owed
      allowedActions: [],
    });
    expect(
      res.body.deposit.statement.map((e: { allowedActions: string[] }) => e.allowedActions),
    ).toEqual([[], [], []]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'DEPOSIT_SETTLED' } });
    expect(audit).toMatchObject({
      entityType: 'DEPOSIT',
      entityId: s.depositId,
      before: { status: 'IN_SETTLEMENT' },
      after: { status: 'SETTLED', unpaidPaise: 0, creditApplied: [] },
    });
    await expectLedgerConsistent(s.leaseId);

    const again = await s.settle();
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe("This deposit is SETTLED, so it can't be settled again.");
  });

  it('refuses while money is held, saying what to do; nothing changes', async () => {
    const s = await setup();
    await s.end();
    const res = await s.settle();
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DEPOSIT_NOT_EMPTY',
      message:
        '₹60,000 is still held. Deduct what the tenants owe from it and refund the rest before settling.',
    });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
    expect(await prisma.auditLog.count({ where: { action: 'DEPOSIT_SETTLED' } })).toBe(0);
  });

  it('refuses before the lease has ended', async () => {
    const s = await setup();
    const res = await s.settle();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      "This lease hasn't ended, so its deposit isn't being settled yet (it's HELD).",
    );
    expect((await api(s.owner).post(`/deposits/${randomUUID()}/settle`, {})).status).toBe(404);
  });

  // All ₹60,000 deducted for a ₹60,000 charge; then credit waiting (see above). The deposit is
  // paid in full first: credit pays the oldest invoice, which would otherwise be its own.
  async function emptyDepositWithWaitingCredit() {
    const s = await setup({ decemberPaid: true });
    const lostKey = await chargePaidByCredit(s);
    await s.end();
    await s.deduct(await s.charge(DEPOSIT, 'New floor'), DEPOSIT);
    return { s, lostKey };
  }

  it('₹0 held, ₹5,000 credit waiting, ₹8,000 owed: offered, and the credit pays first', async () => {
    const { s, lostKey } = await emptyDepositWithWaitingCredit();
    const cleaning = await s.charge(300_000, 'Cleaning');
    await reverseCreditOn(s, lostKey); // ₹5,000 owed again, ₹5,000 credit waiting

    expect(await s.screen()).toMatchObject({
      balancePaise: 0,
      waitingCreditPaise: 500_000,
      settlement: { unpaidPaise: 800_000, refundDuePaise: 0, shortfallPaise: 300_000 },
      allowedActions: ['SETTLE'],
    });
    const res = await s.settle();
    expect(res.status).toBe(200);
    expect(res.body.deposit).toMatchObject({ status: 'SETTLED', balancePaise: 0 });
    expect(res.body.warnings).toEqual([
      {
        code: 'UNPAID_INVOICES',
        message:
          "The tenants still owe ₹3,000 on INV-2026-000003. They can't be archived until it's paid.",
      },
    ]);
    expect(await stateOf(lostKey)).toEqual(['PAID', 500_000]);
    expect(await stateOf(cleaning)).toEqual(['ISSUED', 0]);
    expect(await creditOn(s.leaseId)).toBe(0);
    expect(await prisma.creditTransaction.count({ where: { type: 'SETTLEMENT_TRANSFER' } })).toBe(
      0,
    ); // nothing swept
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'DEPOSIT_SETTLED' } });
    expect(audit.after).toMatchObject({
      unpaidPaise: 300_000,
      creditApplied: [{ invoiceId: lostKey, amountPaise: 500_000 }],
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('credit above what is owed: not offered, and refused naming a refund; the credit still waits', async () => {
    const { s, lostKey } = await emptyDepositWithWaitingCredit();
    await reverseCreditOn(s, lostKey);
    // The tenants pay the reopened charge in cash, so the ₹5,000 credit is owed to nobody.
    const paid = await api(s.owner).post(`/invoices/${lostKey}/payments`, {
      method: 'CASH',
      amountPaise: 500_000,
      paidOn: TODAY,
      payerTenantId: s.priya,
      requestId: randomUUID(),
    });
    expect(paid.status).toBe(201);

    expect(await s.screen()).toMatchObject({
      balancePaise: 0,
      waitingCreditPaise: 500_000,
      settlement: { unpaidPaise: 0, refundDuePaise: 500_000 },
      allowedActions: ['REFUND'], // the way out
    });
    const res = await s.settle();
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'DEPOSIT_NOT_EMPTY',
      message:
        '₹5,000 of credit is waiting on this lease, more than its unpaid invoices need. Refund it before settling.',
    });
    // The sweep the refusal made was rolled back with it.
    expect(await creditOn(s.leaseId)).toBe(500_000);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', 0]);
    await expectLedgerConsistent(s.leaseId, { creditWaits: true });
  });
});
