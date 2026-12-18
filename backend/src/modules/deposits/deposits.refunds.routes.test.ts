import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import {
  DECEMBER,
  DEPOSIT,
  TODAY,
  creditOn,
  settlementLease,
  stateOf,
} from '../../test/depositHelpers.js';
import { addCredit, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { newTenant } from '../../test/leaseHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 27c: refunds from a deposit being settled, and undoing one, against the real app and
// test Postgres. Credit refunds are in credit.refund.routes.test.ts, the races in
// deposits.refunds.races.test.ts. NOW is 12:00 on 17 Dec in India; leases end today.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const REMAINDER = DEPOSIT - DECEMBER; // ₹43,000: what's left once December is deducted

// A token for the Owner the lease helper made, signed at the current (fake) time.
async function freshOwnerToken(): Promise<string> {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

describe('POST /deposits/:id/refunds', () => {
  it('pays back what is due: numbered, on the statement with its recipient, audited', async () => {
    const s = await settlementLease({ decemberPaid: false });
    await s.end();
    await s.deduct(s.december, DECEMBER);
    expect((await s.screen()).allowedActions).toEqual(['REFUND']);

    const res = await s.refund(REMAINDER);
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    const { deposit } = res.body;
    expect(deposit).toMatchObject({
      balancePaise: 0,
      settlement: { unpaid: [], refundDuePaise: 0 },
      totals: { deductedPaise: DECEMBER, refundedPaise: REMAINDER },
      allowedActions: ['SETTLE'],
    });
    expect(deposit.statement.at(-1)).toEqual({
      id: res.body.refundId,
      type: 'REFUND',
      amountPaise: -REMAINDER,
      balanceAfterPaise: 0,
      occurredOn: TODAY,
      createdAt: expect.any(String),
      reason: null,
      invoice: null,
      payment: null,
      number: 'RFD-2026-000001',
      refundMethod: 'UPI',
      reference: 'UTR 4021 7788 1290',
      payee: { id: s.priya, name: 'Priya Sharma' },
      reversesId: null,
      reversedById: null,
      fromLease: null,
      toLease: null,
      allowedActions: ['REVERSE'],
    });

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DEPOSIT_TRANSACTION_CREATED', after: { path: ['type'], equals: 'REFUND' } },
    });
    expect(audit).toMatchObject({
      entityType: 'DEPOSIT',
      entityId: await s.depositId(),
      before: { balancePaise: REMAINDER },
      after: {
        type: 'REFUND',
        leaseId: s.leaseId,
        number: 'RFD-2026-000001',
        method: 'UPI',
        payeeTenantId: s.priya,
        refund: {
          depositId: await s.depositId(),
          depositTransactionId: res.body.refundId,
          amountPaise: -REMAINDER,
          balancePaise: 0,
        },
        creditApplied: [],
        creditSweep: null,
      },
    });

    const settled = await s.settle();
    expect(settled.body.deposit).toMatchObject({
      status: 'SETTLED',
      outcome: 'PARTIALLY_REFUNDED',
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('splits between roommates, one numbered refund each; cash needs no reference', async () => {
    const s = await settlementLease({ roommate: true });
    await s.end();

    const priya = await s.refund(3_500_000);
    const rahul = await s.refund(2_500_000, {
      payeeTenantId: s.rahul,
      method: 'CASH',
      reference: undefined,
    });
    expect([priya.status, rahul.status]).toEqual([201, 201]);
    const refunds = rahul.body.deposit.statement.filter(
      (row: { type: string }) => row.type === 'REFUND',
    );
    expect(refunds).toMatchObject([
      { number: 'RFD-2026-000001', amountPaise: -3_500_000, payee: { name: 'Priya Sharma' } },
      {
        number: 'RFD-2026-000002',
        amountPaise: -2_500_000,
        refundMethod: 'CASH',
        reference: null,
        payee: { id: s.rahul, name: 'Rahul Verma' },
      },
    ]);
    expect(rahul.body.deposit).toMatchObject({ balancePaise: 0, allowedActions: ['SETTLE'] });
    expect((await s.settle()).body.deposit.outcome).toBe('FULLY_REFUNDED');
    await expectLedgerConsistent(s.leaseId);
  });

  it('refuses more than is due, saying what is still owed; a refusal uses no number', async () => {
    const s = await settlementLease({ decemberPaid: false });
    await s.end();

    const over = await s.refund(REMAINDER + 1);
    expect(over.status).toBe(400);
    expect(over.body.error.details).toEqual([
      {
        path: ['amountPaise'],
        message:
          "At most ₹43,000 can be refunded: INV-2026-000912 still needs ₹17,000. Deduct that first, or credit it if you're waiving it.",
      },
    ]);
    expect((await s.refund(REMAINDER)).status).toBe(201); // the rest can go back already
    expect(await prisma.depositTransaction.count({ where: { type: 'REFUND' } })).toBe(1);

    const nothing = await s.refund(100);
    expect(nothing.body.error.details[0].message).toBe(
      "Nothing can be refunded yet: INV-2026-000912 still needs ₹17,000. Deduct that first, or credit it if you're waiving it.",
    );
    await s.deduct(s.december, DECEMBER);
    const empty = await s.refund(100);
    expect(empty.body.error.details[0].message).toBe('The deposit has ₹0 left.');
    const rows = await prisma.depositTransaction.findMany({ where: { type: 'REFUND' } });
    expect(rows.map((row) => row.number)).toEqual(['RFD-2026-000001']);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a retry returns the first refund; the same requestId for anything else is refused', async () => {
    const s = await settlementLease();
    await s.end();
    const body = s.refundBody(1_000_000);
    const post = async (b: object) =>
      api(s.owner).post(`/deposits/${await s.depositId()}/refunds`, b);

    const first = await post(body);
    const again = await post(body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toMatchObject({ created: false, refundId: first.body.refundId });
    for (const changed of [
      { ...body, amountPaise: 2_000_000 },
      { ...body, method: 'BANK_TRANSFER' },
      { ...body, reference: 'UTR 9999' },
    ]) {
      const res = await post(changed);
      expect(res.status, JSON.stringify(changed)).toBe(400);
      expect(res.body.error.details).toEqual([
        {
          path: ['requestId'],
          message:
            'This request was already used for something else. Reload the form and try again.',
        },
      ]);
    }
    expect(await prisma.depositTransaction.count({ where: { type: 'REFUND' } })).toBe(1);
  });

  it('is numbered in the year it is recorded, not the year it was paid', async () => {
    const s = await settlementLease();
    await s.end();
    vi.setSystemTime(new Date('2027-01-02T06:30:00.000Z')); // recorded after New Year
    const owner = await freshOwnerToken(); // the first one expired 15 minutes after it was made

    const res = await api(owner).post(
      `/deposits/${await s.depositId()}/refunds`,
      s.refundBody(DEPOSIT, { paidOn: '2026-12-31' }),
    );
    expect(res.status).toBe(201);
    // Numbered by paidOn, a late entry would add a number to last year's finished series.
    expect(res.body.deposit.statement.at(-1)).toMatchObject({
      number: 'RFD-2027-000001',
      occurredOn: '2026-12-31',
    });
  });

  it('checks the day and the recipient, all at once', async () => {
    const s = await settlementLease();
    await s.end();
    const stranger = await newTenant(s.owner, 'Asha Rao', 'asha@example.com');

    const early = await s.refund(100, { paidOn: '2026-12-16', payeeTenantId: stranger });
    expect(early.status).toBe(400);
    expect(early.body.error.details).toEqual([
      {
        path: ['paidOn'],
        message: "The refund date can't be before the move-out day (2026-12-17).",
      },
      { path: ['payeeTenantId'], message: 'The refund must go to a tenant on this lease.' },
    ]);
    const late = await s.refund(100, { paidOn: '2026-12-18' });
    expect(late.body.error.details).toEqual([
      { path: ['paidOn'], message: "The refund date can't be after today (2026-12-17)." },
    ]);
    expect(await prisma.depositTransaction.count({ where: { type: 'REFUND' } })).toBe(0);
  });

  it('validates the body: strict, a reference for transfers, a method for refunds, at least 1 paisa', async () => {
    const s = await settlementLease();
    await s.end();
    const reference =
      'Enter the UTR of the transfer, so the tenants can match it to their bank statement.';
    for (const method of ['UPI', 'BANK_TRANSFER']) {
      const res = await s.refund(100, { method, reference: undefined });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([{ path: ['reference'], message: reference }]);
    }
    for (const extra of [
      { method: 'CHEQUE' },
      { method: 'RAZORPAY' },
      { amountPaise: 0 },
      { requestId: undefined },
      { paidOn: '17-12-2026' },
      { note: 'extra field' },
    ]) {
      const res = await s.refund(100, extra);
      expect(res.status, JSON.stringify(extra)).toBe(400);
    }
    expect(
      (await api(s.owner).post(`/deposits/${randomUUID()}/refunds`, s.refundBody(100))).status,
    ).toBe(404);
  });

  it('refuses before the lease has ended and once the deposit is settled', async () => {
    const s = await settlementLease();
    const before = await s.refund(100);
    expect(before.status).toBe(409);
    expect(before.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: "This lease hasn't ended, so its deposit isn't being settled yet (it's HELD).",
    });

    await s.end();
    expect((await s.refund(DEPOSIT)).status).toBe(201);
    expect((await s.settle()).status).toBe(200);
    const after = await s.refund(100);
    expect(after.status).toBe(409);
    expect(after.body.error.message).toBe(
      'This deposit is SETTLED, so nothing more can be refunded from it.',
    );
  });

  it('applies credit a reversal left waiting first: what it pays is no longer owed', async () => {
    const s = await settlementLease();
    await addCredit(s.leaseId, 500_000);
    const lostKey = await s.charge(500_000, 'Lost key'); // paid by that credit
    await s.end();
    await s.reverseCreditOn(lostKey); // ₹5,000 owed again, ₹5,000 credit waiting

    expect((await s.screen()).settlement).toMatchObject({
      unpaidPaise: 500_000,
      refundDuePaise: DEPOSIT,
    });
    const res = await s.refund(DEPOSIT);
    expect(res.status).toBe(201);
    expect(await stateOf(lostKey)).toEqual(['PAID', 500_000]);
    expect(await creditOn(s.leaseId)).toBe(0);
    expect(res.body.deposit).toMatchObject({ balancePaise: 0, allowedActions: ['SETTLE'] });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DEPOSIT_TRANSACTION_CREATED', after: { path: ['type'], equals: 'REFUND' } },
    });
    expect(audit.after).toMatchObject({
      creditApplied: [{ invoiceId: lostKey, amountPaise: 500_000 }],
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('credit after the end skips a part-paid deposit invoice: it is CLOSED, and the credit joins the deposit', async () => {
    const s = await settlementLease({ depositPaid: 2_000_000 });
    await s.end();
    expect(await stateOf(s.depositInvoice!)).toEqual(['CLOSED', 2_000_000]);

    await s.creditNote(s.november, 300_000);
    expect(await stateOf(s.depositInvoice!)).toEqual(['CLOSED', 2_000_000]);
    const screen = await s.screen();
    expect(screen).toMatchObject({
      balancePaise: 2_300_000,
      waitingCreditPaise: 0,
      settlement: { unpaid: [], refundDuePaise: 2_300_000 },
      allowedActions: ['REFUND'],
    });
    expect((await s.refund(2_300_000)).status).toBe(201);
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('POST /deposits/:id/refunds/:refundId/reverse', () => {
  it('undoes a refund entered wrongly: the money is back, both rows stay, audited; once only', async () => {
    const s = await settlementLease();
    await s.end();
    const wrong = await s.refund(5_000_000);

    const res = await s.reverseRefund(wrong.body.refundId);
    expect(res.status).toBe(200);
    const { statement } = res.body.deposit;
    expect(res.body.deposit).toMatchObject({
      balancePaise: DEPOSIT,
      totals: { refundedPaise: 0 },
      allowedActions: ['REFUND'],
    });
    expect(statement.slice(-2)).toMatchObject([
      { type: 'REFUND', reversedById: statement.at(-1).id, allowedActions: [] },
      {
        type: 'REFUND_REVERSAL',
        amountPaise: 5_000_000,
        balanceAfterPaise: DEPOSIT,
        reason: 'Typed the wrong amount',
        reversesId: wrong.body.refundId,
        number: null,
        payee: null,
        allowedActions: [],
      },
    ]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: 'DEPOSIT_TRANSACTION_CREATED',
        after: { path: ['type'], equals: 'REFUND_REVERSAL' },
      },
    });
    expect(audit).toMatchObject({
      reason: 'Typed the wrong amount',
      before: { balancePaise: 1_000_000 },
      after: { number: 'RFD-2026-000001', refundReversal: { amountPaise: 5_000_000 } },
    });

    const twice = await s.reverseRefund(wrong.body.refundId);
    expect(twice.status).toBe(409);
    expect(twice.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'RFD-2026-000001 is already reversed.',
    });
    // The right refund gets the next number: the wrong one is still on record.
    const right = await s.refund(DEPOSIT);
    expect(right.body.deposit.statement.at(-1).number).toBe('RFD-2026-000002');
    await expectLedgerConsistent(s.leaseId);
  });

  it('only a refund of this deposit, with a reason', async () => {
    const s = await settlementLease({ decemberPaid: false });
    await s.end();
    await s.deduct(s.december, DECEMBER);
    const deduction = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'DEDUCTION' },
    });
    for (const id of [deduction.id, randomUUID(), 'nope']) {
      const res = await s.reverseRefund(id);
      expect(res.status, id).toBe(404);
      expect(res.body.error.message).toBe('Refund not found');
    }
    const refund = await s.refund(REMAINDER);
    const post = async (body: object) =>
      api(s.owner).post(
        `/deposits/${await s.depositId()}/refunds/${refund.body.refundId}/reverse`,
        body,
      );
    expect((await post({})).status).toBe(400);
    expect((await post({ reason: '  ' })).status).toBe(400);
  });

  it('only while the deposit is being settled: once settled the button goes and it is refused', async () => {
    const s = await settlementLease();
    await s.end();
    const refund = await s.refund(DEPOSIT);
    await s.settle();

    expect((await s.screen()).statement.at(-1).allowedActions).toEqual([]);
    const res = await s.reverseRefund(refund.body.refundId);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("This deposit is SETTLED, so its refunds can't be undone.");
  });
});
