import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { ACTIVATED_AT, endRenewal, RENT, renewedLease } from '../../test/chainHelpers.js';
import {
  DECEMBER,
  DEPOSIT,
  settlementLease,
  TODAY,
  type SettlementLease,
} from '../../test/depositHelpers.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { capture } from '../../test/onlinePaymentHelpers.js';
import {
  countStatements,
  me,
  portalWorld,
  primary,
  privateValues,
  tokenOf,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readMyLeases } from '../leases/myLeases.reads.js';
import type { MyDeposit } from './myDeposits.service.js';

// Piece 37: GET /me/leases/:id/deposit. Every row is written by the Owner's real endpoints:
// settlementLease is Priya and Rahul's lease on 17 Dec, renewedLease the chain on 20 Nov.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real read wrapped in vi.fn, so the race can pause a request right after it.
vi.mock('../leases/myLeases.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/myLeases.reads.js')>();
  return { ...actual, readMyLeases: vi.fn(actual.readMyLeases) };
});

const NOW = new Date('2026-12-17T06:30:00.000Z');
const NOT_FOUND = { code: 'NOT_FOUND', message: 'Lease not found' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

// Read as `tenantId`, with a token made now: the clock moves in the renewal tests.
async function depositOf(tenantId: string, leaseId: string): Promise<MyDeposit> {
  const res = await me(await tokenOf(tenantId), `/leases/${leaseId}/deposit`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.deposit;
}

// The rows add up from 0 to each balance shown, and to what's held.
function expectAddsUp(deposit: MyDeposit): void {
  let running = 0;
  for (const row of deposit.statement) {
    running += row.amountPaise;
    expect(row.balanceAfterPaise).toBe(running);
  }
  expect(deposit.balancePaise).toBe(running);
}

function payDeposit(s: SettlementLease, payerTenantId: string, amountPaise: number) {
  return api(s.owner).post(`/invoices/${s.depositInvoice}/payments`, {
    method: 'CASH',
    amountPaise,
    paidOn: '2026-12-10',
    payerTenantId,
    requestId: randomUUID(),
  });
}

const row = {
  id: expect.any(String),
  occurredOn: TODAY,
  payment: null,
  invoice: null,
  refund: null,
  fromLease: null,
  toLease: null,
};
const NO_TOTALS = {
  collectedPaise: 0,
  transferredPaise: 0,
  creditPaise: 0,
  deductedPaise: 0,
  refundedPaise: 0,
  releasedPaise: 0,
};

// ── The whole story ──

describe('GET /me/leases/:id/deposit', () => {
  it('shows what is paid, held, deducted and paid back, to both roommates', async () => {
    const s = await settlementLease({ depositPaid: 0, roommate: true });
    const { priya, leaseId } = s;
    const rahul = s.rahul!;

    // Rahul pays ₹20,000 of the ₹60,000.
    const first = await payDeposit(s, rahul, 2_000_000);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const rahulPaid = {
      ...row,
      type: 'COLLECTION',
      amountPaise: 2_000_000,
      balanceAfterPaise: 2_000_000,
      occurredOn: '2026-12-10',
      payment: {
        id: first.body.payment.id,
        method: 'CASH',
        receiptNumber: first.body.payment.receiptNumber,
        payer: { name: 'Rahul Verma', isMe: false },
      },
    };
    expect(first.body.payment.receiptNumber).toMatch(/^RCPT-/);
    const place = {
      flat: { number: '101' },
      floor: { number: 1, label: null },
      building: { name: 'Sunrise Apartments' },
    };
    expect(await depositOf(priya, leaseId)).toEqual({
      status: 'PENDING',
      requiredPaise: DEPOSIT,
      balancePaise: 2_000_000,
      toCollectPaise: 4_000_000,
      unpaidInvoices: [
        { id: s.depositInvoice, number: 'INV-2026-000901', balancePaise: 4_000_000 },
      ],
      creditBalancePaise: 0,
      settledAt: null,
      outcome: null,
      totals: { ...NO_TOTALS, collectedPaise: 2_000_000 },
      lease: { id: leaseId, status: 'ACTIVE' },
      ...place,
      statement: [rahulPaid],
    });

    // Priya pays the rest, and the lease ends. ₹4,000 of painting comes out of the deposit.
    const second = await payDeposit(s, priya, 4_000_000);
    expect(second.status).toBe(201);
    expect(await depositOf(priya, leaseId)).toMatchObject({
      status: 'HELD',
      balancePaise: DEPOSIT,
      toCollectPaise: 0,
      unpaidInvoices: [],
    });
    await s.end();
    const painting = await s.charge(400_000);
    await s.deduct(painting, 400_000);

    // ₹56,000 back to Priya by mistake, undone; then ₹30,000 to Priya and ₹26,000 to Rahul.
    const wrong = await s.refund(5_600_000);
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(201);
    expect((await s.reverseRefund(wrong.body.refundId)).status).toBe(200);
    expect((await s.refund(3_000_000)).status).toBe(201);
    const cash = { payeeTenantId: rahul, method: 'CASH', reference: 'Handed over at the flat' };
    expect((await s.refund(2_600_000, cash)).status).toBe(201);
    expect(await depositOf(priya, leaseId)).toMatchObject({
      status: 'IN_SETTLEMENT',
      outcome: null,
      balancePaise: 0,
      toCollectPaise: 0,
    });
    expect((await s.settle()).status).toBe(200);
    await expectLedgerConsistent(leaseId);

    const deposit = await depositOf(priya, leaseId);
    const back = (number: string, undone: boolean) => ({
      number,
      method: 'UPI',
      reference: 'UTR 4021 7788 1290',
      payee: { name: 'Priya Sharma', isMe: true },
      undone,
    });
    expect(deposit).toEqual({
      status: 'SETTLED',
      requiredPaise: DEPOSIT,
      balancePaise: 0,
      toCollectPaise: 0,
      unpaidInvoices: [],
      creditBalancePaise: 0,
      settledAt: expect.any(String),
      outcome: 'PARTIALLY_REFUNDED',
      totals: {
        ...NO_TOTALS,
        collectedPaise: DEPOSIT,
        deductedPaise: 400_000,
        refundedPaise: 5_600_000,
      },
      lease: { id: leaseId, status: 'ENDED' },
      ...place,
      statement: [
        rahulPaid,
        {
          ...rahulPaid,
          amountPaise: 4_000_000,
          balanceAfterPaise: DEPOSIT,
          payment: {
            id: second.body.payment.id,
            method: 'CASH',
            receiptNumber: second.body.payment.receiptNumber,
            payer: { name: 'Priya Sharma', isMe: true },
          },
        },
        {
          ...row,
          type: 'DEDUCTION',
          amountPaise: -400_000,
          balanceAfterPaise: 5_600_000,
          invoice: {
            id: painting,
            number: expect.stringMatching(/^INV-2026-/),
            type: 'CHARGE',
            description: 'Repainting the bedroom',
            earlierLease: false,
          },
        },
        {
          ...row,
          type: 'REFUND',
          amountPaise: -5_600_000,
          balanceAfterPaise: 0,
          refund: back('RFD-2026-000001', true),
        },
        {
          ...row,
          type: 'REFUND_REVERSAL',
          amountPaise: 5_600_000,
          balanceAfterPaise: 5_600_000,
          refund: back('RFD-2026-000001', true),
        },
        {
          ...row,
          type: 'REFUND',
          amountPaise: -3_000_000,
          balanceAfterPaise: 2_600_000,
          refund: back('RFD-2026-000002', false),
        },
        {
          ...row,
          type: 'REFUND',
          amountPaise: -2_600_000,
          balanceAfterPaise: 0,
          refund: {
            number: 'RFD-2026-000003',
            method: 'CASH',
            reference: null, // Rahul's, not Priya's to read
            payee: { name: 'Rahul Verma', isMe: false },
            undone: false,
          },
        },
      ],
    });
    expectAddsUp(deposit);

    // Rahul reads the same, except who "me" is and whose reference he gets.
    const his = await depositOf(rahul, leaseId);
    expect(his.statement.map((entry) => entry.refund?.reference ?? null)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      'Handed over at the flat',
    ]);
    const same = (view: MyDeposit) =>
      JSON.parse(
        JSON.stringify(view, (key, value: unknown) =>
          key === 'isMe' || key === 'reference' ? undefined : value,
        ),
      );
    expect(same(his)).toEqual(same(deposit));
    expect(his.statement[0]!.payment!.payer!.isMe).toBe(true);
  });

  it('a reversed payment and an undone deduction show what they undo', async () => {
    const s = await settlementLease({ depositPaid: 0, roommate: true });
    const bounced = await payDeposit(s, s.rahul!, 2_000_000);
    const paymentId: string = bounced.body.payment.id;
    const reverse = (id: string) =>
      api(s.owner).post(`/payments/${id}/reverse`, { reason: 'Typed twice' });
    expect((await reverse(paymentId)).status).toBe(200);
    expect((await payDeposit(s, s.priya, DEPOSIT)).status).toBe(201);
    await s.end();
    const painting = await s.charge(400_000);
    const { payment } = await s.deduct(painting, 400_000);
    expect((await reverse(payment.id)).status).toBe(200);

    const deposit = await depositOf(s.priya, s.leaseId);
    expect(deposit.statement.map(({ type, amountPaise }) => [type, amountPaise])).toEqual([
      ['COLLECTION', 2_000_000],
      ['REVERSAL', -2_000_000],
      ['COLLECTION', DEPOSIT],
      ['DEDUCTION', -400_000],
      ['DEDUCTION_REVERSAL', 400_000],
    ]);
    expect(deposit.statement[1]!.payment).toMatchObject({
      id: paymentId,
      payer: { name: 'Rahul Verma' },
    });
    expect(deposit.statement[4]).toMatchObject({ payment: null, invoice: { id: painting } });
    expect(deposit.totals).toEqual({ ...NO_TOTALS, collectedPaise: DEPOSIT });
    expectAddsUp(deposit);
  });

  it('every other outcome: all of it back, or all of it used', async () => {
    const back = await settlementLease();
    await back.end();
    expect((await back.refund(DEPOSIT)).status).toBe(201);
    expect((await back.settle()).status).toBe(200);
    expect((await depositOf(back.priya, back.leaseId)).outcome).toBe('FULLY_REFUNDED');
  });

  it('all of it used pays what was owed: FORFEITED', async () => {
    const s = await settlementLease({ depositPaise: DECEMBER, decemberPaid: false });
    await s.end();
    // December's rent is owed, but it isn't part of collecting the deposit.
    expect((await depositOf(s.priya, s.leaseId)).unpaidInvoices).toEqual([]);
    await s.deduct(s.december, DECEMBER);
    expect((await s.settle()).status).toBe(200);
    expect((await depositOf(s.priya, s.leaseId)).outcome).toBe('FORFEITED');
  });

  it('never collected: nothing left to pay once the lease has ended', async () => {
    const s = await settlementLease({ depositPaid: 0 });
    await s.end();
    expect(await depositOf(s.priya, s.leaseId)).toMatchObject({
      status: 'SETTLED',
      outcome: 'NOTHING_HELD',
      requiredPaise: DEPOSIT,
      toCollectPaise: 0,
      unpaidInvoices: [],
      statement: [],
    });
  });

  it('is null when the lease has none, until leftover credit needs one to be settled', async () => {
    const s = await settlementLease({ depositPaise: 0 });
    const token = await tokenOf(s.priya);
    const none = await me(token, `/leases/${s.leaseId}/deposit`);
    expect([none.status, none.body]).toEqual([200, { deposit: null }]);

    await addCredit(s.leaseId, 500_000);
    await s.end();
    const deposit = await depositOf(s.priya, s.leaseId);
    expect(deposit).toMatchObject({
      status: 'IN_SETTLEMENT',
      requiredPaise: 0,
      balancePaise: 500_000,
      toCollectPaise: 0,
      creditBalancePaise: 0,
      totals: { creditPaise: 500_000 },
      statement: [{ type: 'CREDIT_TRANSFER', amountPaise: 500_000, payment: null, invoice: null }],
    });
    const list = await me(token, '/leases');
    expect(list.body.items[0]).toMatchObject({
      deposit: { status: 'IN_SETTLEMENT', balancePaise: 500_000 },
      creditBalancePaise: 0,
    });
  });

  it('follows the amount the lease requires, up and down', async () => {
    const s = await settlementLease();
    const change = (depositPaise: number) =>
      api(s.owner).post(`/leases/${s.leaseId}/deposit-amount`, {
        depositPaise,
        reason: 'Agreed on the phone',
      });
    const raised = await change(DEPOSIT + 1_000_000);
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    const topUp = raised.body.depositChange.newInvoice;
    expect(await depositOf(s.priya, s.leaseId)).toMatchObject({
      status: 'PENDING',
      requiredPaise: DEPOSIT + 1_000_000,
      balancePaise: DEPOSIT,
      toCollectPaise: 1_000_000,
      unpaidInvoices: [{ id: topUp.id, number: topUp.number, balancePaise: 1_000_000 }],
    });

    expect((await change(5_000_000)).status).toBe(200);
    const deposit = await depositOf(s.priya, s.leaseId);
    expect(deposit).toMatchObject({
      status: 'HELD',
      requiredPaise: 5_000_000,
      balancePaise: 5_000_000,
      toCollectPaise: 0,
      unpaidInvoices: [],
      creditBalancePaise: 1_000_000, // where the released ₹10,000 went
      totals: { releasedPaise: 1_000_000 },
    });
    expect(deposit.statement.at(-1)).toEqual({
      ...row,
      type: 'RELEASE',
      amountPaise: -1_000_000,
      balanceAfterPaise: 5_000_000,
    });
  });
});

// ── Renewals ──

describe('a renewal chain', () => {
  beforeEach(() => {
    vi.setSystemTime(ACTIVATED_AT);
  });

  it('links the two leases for somebody on both, and only for them', async () => {
    const chain = await renewedLease({ rahulLeaves: true, ashaJoins: true });
    await chain.activate();
    const { oldId, renewalId, priya, rahul } = chain;
    const asha = chain.asha!;

    const old = await depositOf(priya, oldId);
    expect(old).toMatchObject({
      status: 'SETTLED',
      outcome: 'TRANSFERRED',
      balancePaise: 0,
      totals: { collectedPaise: 6_000_000, transferredPaise: -6_000_000 },
    });
    expect(old.statement.at(-1)).toMatchObject({
      type: 'TRANSFER_OUT',
      fromLease: null,
      toLease: { id: renewalId, startDate: '2026-12-01' },
    });
    expect(old.statement[0]).toMatchObject({ fromLease: null, toLease: null });
    const renewal = await depositOf(priya, renewalId);
    expect(renewal).toMatchObject({
      status: 'HELD',
      outcome: null,
      balancePaise: 6_000_000,
      totals: { collectedPaise: 0, transferredPaise: 6_000_000 },
      statement: [
        {
          type: 'TRANSFER_IN',
          amountPaise: 6_000_000,
          fromLease: { id: oldId, startDate: '2026-11-01' },
          toLease: null,
        },
      ],
    });

    // Rahul left at the renewal: his own lease's page is the same, without the link.
    expect(await depositOf(rahul, oldId)).toEqual({
      ...old,
      statement: old.statement.map((entry) => ({ ...entry, toLease: null })),
    });
    expect((await me(await tokenOf(rahul), `/leases/${renewalId}/deposit`)).status).toBe(404);
    // Asha joined at it.
    expect(await depositOf(asha, renewalId)).toEqual({
      ...renewal,
      statement: renewal.statement.map((entry) => ({ ...entry, fromLease: null })),
    });
    expect((await me(await tokenOf(asha), `/leases/${oldId}/deposit`)).status).toBe(404);
    expect(JSON.stringify(await depositOf(asha, renewalId))).not.toContain(oldId);
    expect(JSON.stringify(await depositOf(rahul, oldId))).not.toContain(renewalId);
  });

  it('a deduction for the older lease: details only for somebody who was on it', async () => {
    const chain = await renewedLease({ ashaJoins: true });
    await chain.activate();
    const s = await endRenewal(chain);
    expect((await s.deduct(chain.november, 1_000_000)).status).toBe(201);
    expect((await s.deduct(s.december, 3_300_000)).status).toBe(201);

    const invoices = (deposit: MyDeposit) =>
      deposit.statement.flatMap((entry) => (entry.invoice === null ? [] : [entry.invoice]));
    const hers = await depositOf(chain.priya, chain.renewalId);
    const december = {
      id: s.december,
      number: expect.any(String),
      type: 'RENT',
      description: expect.stringContaining('December'),
      earlierLease: false,
    };
    expect(invoices(hers)).toEqual([
      {
        id: chain.november,
        number: 'INV-2026-000911',
        type: 'RENT',
        description: 'Charge 911',
        earlierLease: true,
      },
      december,
    ]);
    // Only the transfer's own row links to the old lease.
    expect(hers.statement.map((entry) => entry.fromLease?.id ?? null)).toEqual([
      chain.oldId,
      null,
      null,
    ]);
    const ashas = await depositOf(chain.asha!, chain.renewalId);
    expect(invoices(ashas)).toEqual([
      { id: null, number: null, type: 'RENT', description: null, earlierLease: true },
      december,
    ]);
    expect(ashas.statement.map((entry) => entry.amountPaise)).toEqual(
      hers.statement.map((entry) => entry.amountPaise),
    );
    // And every invoice linked is one they can open.
    for (const [tenantId, view] of [
      [chain.priya, hers],
      [chain.asha!, ashas],
    ] as const) {
      const token = await tokenOf(tenantId);
      for (const { id } of invoices(view)) {
        expect(id === null ? 200 : (await me(token, `/invoices/${id}`)).status).toBe(200);
      }
    }
    expect(JSON.stringify(ashas)).not.toContain(chain.november);
  });

  // Everything the Owner can type on the way, each with its own marker. None may reach anybody
  // on either lease, through any of the pages that show money.
  it('never sends the Owner`s notes, a roommate`s details or Razorpay`s ids', async () => {
    const chain = await renewedLease({
      novemberPaid: RENT,
      rahulLeaves: true,
      ashaJoins: true,
      renewalDeposit: 4_000_000,
    });
    const { oldId, renewalId, priya, rahul } = chain;
    const asha = chain.asha!;
    const ok = async (path: string, body: object) => {
      const res = await api(chain.owner).post(path, body);
      expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
      return res.body;
    };
    // The old lease: ₹500 paid too much, reversed; then the deposit lowered by ₹10,000, which
    // waits as credit. The terms of the renewal are typed too.
    const wrong = await chain.pay(chain.november, 50_000);
    await ok(`/payments/${wrong.body.payment.id}/reverse`, { reason: 'MARK-reverse-payment' });
    const online = await addPendingPayment(chain.november, 70_000, rahul);
    await capture(online); // late: paid already, so all of it becomes credit
    await ok(`/leases/${oldId}/deposit-amount`, {
      depositPaise: 5_000_000,
      reason: 'MARK-deposit-change',
    });
    const terms = await api(chain.owner).patch(`/leases/${renewalId}`, { terms: 'MARK-terms' });
    expect(terms.status).toBe(200);
    await chain.activate();

    // Both credit TRANSFER_IN rows, in the app's own words and nobody else's.
    const credit = await me(await tokenOf(asha), `/leases/${renewalId}/credit`);
    expect(
      credit.body.items.map((e: { type: string; reason: string }) => [e.type, e.reason]),
    ).toEqual([
      ['TRANSFER_IN', 'Credit from the previous lease'],
      ['TRANSFER_IN', 'Deposit from the previous lease above the new ₹40,000'],
    ]);

    // The renewal ends with a note. Its settlement: a deduction and a refund, both undone.
    const overpaid = await api(chain.owner).post(`/leases/${renewalId}/deposit-amount`, {
      depositPaise: 3_900_000,
      reason: 'MARK-deposit-change-2',
    });
    expect(overpaid.status, JSON.stringify(overpaid.body)).toBe(200);
    await chain.moveClockTo(new Date('2026-12-31T06:30:00.000Z'));
    await ok(`/leases/${renewalId}/end`, { moveOutDate: '2026-12-31', note: 'MARK-end-note' });
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId: renewalId },
    });
    const {
      id: december,
      totalPaise,
      paidPaise,
    } = await prisma.invoice.findFirstOrThrow({
      where: { leaseId: renewalId, type: 'RENT' },
    });
    const deduct = () =>
      ok(`/deposits/${depositId}/deductions`, {
        invoiceId: december,
        amountPaise: totalPaise - paidPaise,
        requestId: randomUUID(),
      });
    const undone = await deduct();
    await ok(`/payments/${undone.payment.id}/reverse`, { reason: 'MARK-undo-deduction' });
    await deduct();
    const refund = await ok(`/deposits/${depositId}/refunds`, {
      requestId: randomUUID(),
      amountPaise: 100_000,
      method: 'UPI',
      paidOn: '2026-12-31',
      payeeTenantId: asha,
      reference: 'rfnd_FP8QHiV938haTz',
    });
    await ok(`/deposits/${depositId}/refunds/${refund.refundId}/reverse`, {
      reason: 'MARK-undo-refund',
    });

    const people = { priya, rahul, asha };
    const details = new Map<string, string[]>();
    for (const [name, id] of Object.entries(people)) {
      details.set(name, await privateValues([id]));
    }
    // Every marker really is stored, so their absence below means something.
    const stored = JSON.stringify(
      await Promise.all([
        prisma.creditTransaction.findMany({ select: { reason: true } }),
        prisma.depositTransaction.findMany({ select: { reason: true, reference: true } }),
        prisma.payment.findMany({ select: { reversalReason: true, razorpayOrderId: true } }),
        prisma.lease.findMany({ select: { endNote: true, terms: true } }),
      ]),
    );
    const markers = [
      'MARK-reverse-payment',
      'MARK-deposit-change',
      'MARK-deposit-change-2',
      'MARK-end-note',
      'MARK-terms',
      'MARK-undo-deduction',
      'MARK-undo-refund',
      'rfnd_',
      'order_test_',
    ];
    for (const marker of markers) {
      expect(stored).toContain(marker);
    }

    for (const [name, tenantId] of Object.entries(people)) {
      const token = await tokenOf(tenantId);
      const leases = await me(token, '/leases');
      const ids: string[] = leases.body.items.map((lease: { id: string }) => lease.id);
      expect(ids).toHaveLength(name === 'priya' ? 2 : 1);
      const pages = [JSON.stringify(leases.body)];
      for (const id of ids) {
        for (const page of ['deposit', 'credit']) {
          const res = await me(token, `/leases/${id}/${page}`);
          expect(res.status).toBe(200);
          pages.push(JSON.stringify(res.body));
        }
      }
      const everyone = [...details.values()].flat(); // my own ids aren't sent either
      for (const secret of ['MARK', 'rfnd_', 'order_test_', `pay_${online}`, ...everyone]) {
        expect(pages.join('\n'), `${name} sees ${secret}`).not.toContain(secret);
      }
    }
  });
});

// ── Who ──

describe('whose deposit', () => {
  it('is the same 404 for a lease I`m not on, can`t see yet, or that doesn`t exist', async () => {
    const world = await portalWorld();
    const draft = await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.priya)]);
    const cancelled = await addLeaseWithRoster(world.f104, 'CANCELLED', [primary(world.priya)]);
    const token = await tokenOf(world.priya);
    for (const id of [world.old, world.other, draft, cancelled, randomUUID(), 'not-a-uuid']) {
      const res = await me(token, `/leases/${id}/deposit`);
      expect(res.status, id).toBe(404);
      expect(res.body.error, id).toEqual(NOT_FOUND);
    }
  });

  it('needs an active tenant: no token 401, an Owner 403, login disabled 401', async () => {
    const world = await portalWorld();
    const path = `/leases/${world.home}/deposit`;
    const token = await tokenOf(world.priya);
    expect((await me(token, path)).status).toBe(200);
    expect((await request(app).get(`/api/v1/me${path}`)).status).toBe(401);
    expect((await me(world.owner, path)).status).toBe(403);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    await prisma.user.update({ where: { id: userId }, data: { loginEnabled: false } });
    expect((await me(token, path)).status).toBe(401);
  });

  it('runs the same number of statements for a few rows and for many', async () => {
    const s = await settlementLease({ depositPaid: 0, roommate: true });
    const token = await tokenOf(s.priya);
    const read = () => me(token, `/leases/${s.leaseId}/deposit`);
    expect((await payDeposit(s, s.rahul!, 100_000)).status).toBe(201);
    const few = await countStatements(read);
    for (let i = 0; i < 5; i += 1) {
      expect((await payDeposit(s, i % 2 ? s.rahul! : s.priya, 100_000)).status).toBe(201);
    }
    expect(await countStatements(read)).toBe(few);
  });
});

// Run 10× on the real code and 10× without the snapshot (all fail) while building piece 37.
it('R-mydep: the lease ending between the reads can`t show the same money twice', async () => {
  const s = await settlementLease();
  await addInvoice(s.leaseId, 950, { status: 'PAID' });
  await addCredit(s.leaseId, 500_000);
  const token = await tokenOf(s.priya);
  const real = await vi.importActual<typeof import('../leases/myLeases.reads.js')>(
    '../leases/myLeases.reads.js',
  );
  const leasesRead = pauseAfter(vi.mocked(readMyLeases), real.readMyLeases);

  const page = track(me(token, `/leases/${s.leaseId}/deposit`));
  await leasesRead;
  await s.end(); // sweeps the ₹5,000 credit into the deposit
  expect(page.isDone()).toBe(false); // committed before the deposit was read

  const { deposit } = (await page.promise).body as { deposit: MyDeposit };
  expect(deposit.creditBalancePaise + deposit.balancePaise).toBe(DEPOSIT + 500_000);
  expect(deposit).toMatchObject({
    status: 'HELD',
    creditBalancePaise: 500_000,
    lease: { status: 'ACTIVE' },
  });
  expect(await depositOf(s.priya, s.leaseId)).toMatchObject({
    status: 'IN_SETTLEMENT',
    creditBalancePaise: 0,
    balancePaise: DEPOSIT + 500_000,
  });
});
