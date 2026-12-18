import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  ACTIVATED_AT,
  DEPOSIT,
  endRenewal,
  NEW_RENT,
  renewedLease,
} from '../../test/chainHelpers.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 28c: after a renewal. The renewal's deposit settles what the whole chain owes, money
// that moved to the renewal can't be reversed on the old lease, and a roommate who left at the
// renewal can't be archived before the old lease's last day. The chain is built in
// chainHelpers.ts (Priya's lease 1 to 30 Nov, renewed from 1 Dec, activated on 20 Nov); the
// races are in deposits.chain.races.test.ts.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ACTIVATED_AT);
});

afterEach(() => {
  vi.useRealTimers();
});

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

async function expectBothConsistent(oldId: string, renewalId: string): Promise<void> {
  await expectLedgerConsistent(oldId);
  await expectLedgerConsistent(renewalId);
}

describe('settling a renewed lease`s deposit across the chain', () => {
  it('lists the old lease`s unpaid invoices too, each with its lease, and links the transfers', async () => {
    const chain = await renewedLease();
    await chain.activate();
    const s = await endRenewal(chain);

    const screen = await s.screen();
    expect(screen.settlement).toEqual({
      unpaid: [
        {
          invoiceId: chain.november,
          number: 'INV-2026-000911',
          type: 'RENT',
          description: 'Charge 911',
          lease: { id: chain.oldId, startDate: '2026-11-01', current: false },
          dueDate: '2026-11-05',
          duePaise: 1_000_000,
          fromCreditPaise: 0,
          proposedPaise: 1_000_000,
        },
        expect.objectContaining({
          invoiceId: s.december,
          lease: { id: chain.renewalId, startDate: '2026-12-01', current: true },
          duePaise: NEW_RENT,
          proposedPaise: NEW_RENT,
        }),
      ],
      unpaidPaise: 4_300_000,
      refundDuePaise: 1_700_000, // ₹60,000 − ₹10,000 − ₹33,000
      shortfallPaise: 0,
    });
    expect(screen.allowedActions).toEqual(['DEDUCT', 'REFUND']);
    // The deposit arrived from the old lease, which the row links to.
    expect(screen.statement[0]).toMatchObject({
      type: 'TRANSFER_IN',
      amountPaise: DEPOSIT,
      fromLease: { id: chain.oldId, startDate: '2026-11-01' },
      toLease: null,
    });

    // And the old deposit's statement links the other way.
    const old = await prisma.deposit.findUniqueOrThrow({ where: { leaseId: chain.oldId } });
    const oldScreen = (await api(chain.owner).get(`/deposits/${old.id}`)).body.deposit;
    expect(oldScreen).toMatchObject({
      status: 'SETTLED',
      outcome: 'TRANSFERRED',
      settlement: null,
    });
    expect(oldScreen.statement.at(-1)).toMatchObject({
      type: 'TRANSFER_OUT',
      amountPaise: -DEPOSIT,
      fromLease: null,
      toLease: { id: chain.renewalId, startDate: '2026-12-01' },
    });
  });

  it('deducts an old lease`s invoice from the renewal`s deposit, and undoes it', async () => {
    const chain = await renewedLease();
    await chain.activate();
    const s = await endRenewal(chain);

    const res = await s.deduct(chain.november, 1_000_000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stateOf(chain.november)).toEqual(['PAID', 3_100_000]);
    expect(await depositOf(chain.renewalId)).toEqual(['IN_SETTLEMENT', 5_000_000]);
    expect(res.body.deposit.statement.at(-1)).toMatchObject({
      type: 'DEDUCTION',
      amountPaise: -1_000_000,
      invoice: { id: chain.november, number: 'INV-2026-000911', type: 'RENT' },
      allowedActions: ['REVERSE'],
    });
    // On the old invoice's page too: its deposit is SETTLED, but the deduction's is not.
    const page = (await api(chain.owner).get(`/invoices/${chain.november}`)).body.invoice;
    const deduction = page.payments.find(
      (payment: { method: string }) => payment.method === 'DEPOSIT_ADJUSTMENT',
    );
    expect(deduction.allowedActions).toEqual(['REVERSE']);
    await expectBothConsistent(chain.oldId, chain.renewalId);

    const undone = await api(chain.owner).post(`/payments/${res.body.payment.id}/reverse`, {
      reason: 'Deducted by mistake',
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await stateOf(chain.november)).toEqual(['PARTIALLY_PAID', 2_100_000]);
    expect(await depositOf(chain.renewalId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
    const reversal = await prisma.depositTransaction.findFirstOrThrow({
      where: { type: 'DEDUCTION_REVERSAL' },
      select: { amountPaise: true, deposit: { select: { leaseId: true } } },
    });
    expect(reversal).toEqual({ amountPaise: 1_000_000, deposit: { leaseId: chain.renewalId } });
    await expectBothConsistent(chain.oldId, chain.renewalId);
  });

  it('refunds only what is left once the old lease`s debts are paid too', async () => {
    const chain = await renewedLease();
    await chain.activate();
    const s = await endRenewal(chain);

    const tooMuch = await s.refund(1_700_001);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.details).toEqual([
      {
        path: ['amountPaise'],
        message: `At most ₹17,000 can be refunded: INV-2026-000911 and ${await numberOf(s.december)} still need ₹43,000. Deduct that first, or credit it if you're waiving it.`,
      },
    ]);

    expect((await s.deduct(chain.november, 1_000_000)).status).toBe(201);
    expect((await s.deduct(s.december, NEW_RENT)).status).toBe(201);
    expect((await s.refund(1_700_000)).status).toBe(201);
    const settled = await s.settle();
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect(settled.body).toMatchObject({
      deposit: { status: 'SETTLED', outcome: 'PARTIALLY_REFUNDED' },
      warnings: [],
    });
    await expectBothConsistent(chain.oldId, chain.renewalId);
  });

  it('warns at settling about what the old lease still owes once the deposit is used up', async () => {
    const chain = await renewedLease({ novemberPaid: 0 }); // owes ₹31,000 + ₹33,000
    await chain.activate();
    const s = await endRenewal(chain);
    expect((await s.screen()).settlement).toMatchObject({
      unpaidPaise: 6_400_000,
      refundDuePaise: 0,
      shortfallPaise: 400_000,
    });

    expect((await s.deduct(s.december, NEW_RENT)).status).toBe(201);
    expect((await s.deduct(chain.november, 2_700_000)).status).toBe(201);
    const settled = await s.settle();
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect(settled.body.warnings).toEqual([
      {
        code: 'UNPAID_INVOICES',
        message:
          "The tenants still owe ₹4,000 on INV-2026-000911. They can't be archived until it's paid.",
      },
    ]);
  });

  it('refuses an invoice of a lease outside the chain', async () => {
    const chain = await renewedLease();
    await chain.activate();
    const elsewhere = await addLeaseWithRoster(chain.otherFlatId, 'ACTIVE', []);
    const foreign = await addInvoice(elsewhere, 950);
    const s = await endRenewal(chain);

    const res = await s.deduct(foreign, 100);
    expect([res.status, res.body.error.details]).toEqual([
      400,
      [{ path: ['invoiceId'], message: 'INV-2026-000950 is an invoice of another lease.' }],
    ]);
    // The old lease's deposit invoice is in the chain, but a deposit can't pay a deposit.
    const own = await s.deduct(chain.depositInvoice, 100);
    expect([own.status, own.body.error.message]).toEqual([
      409,
      "INV-2026-000901 is the deposit invoice: the deposit can't pay itself.",
    ]);
    expect(await depositOf(chain.renewalId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
  });
});

async function numberOf(invoiceId: string): Promise<string> {
  const { number } = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return number;
}

describe('money that moved to the renewal', () => {
  it('refuses to reverse an old-lease overpayment whose credit moved, naming the renewal', async () => {
    const chain = await renewedLease({ novemberPaid: 3_100_000 });
    const paid = await chain.pay(chain.november, 400_000); // all credit: November is paid
    expect(paid.status).toBe(201);
    await chain.activate(); // the ₹4,000 moves to the renewal

    const res = await api(chain.owner).post(`/payments/${paid.body.payment.id}/reverse`, {
      reason: 'The cash was never handed over',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'CREDIT_SPENT',
      message: `₹4,000 of the credit from ${paid.body.payment.receiptNumber} moved to the renewal (from 2026-12-01) when it was activated, so this payment can't be reversed. If the money never arrived, raise a charge on the renewal for it.`,
    });
    await expectBothConsistent(chain.oldId, chain.renewalId);
  });

  it('refuses to reverse a payment into the old deposit once it moved, naming the renewal', async () => {
    const chain = await renewedLease();
    await chain.activate();
    const { id } = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: chain.depositInvoice },
    });

    const page = (await api(chain.owner).get(`/invoices/${chain.depositInvoice}`)).body.invoice;
    expect(page.payments[0].allowedActions).toEqual([]);
    const res = await api(chain.owner).post(`/payments/${id}/reverse`, {
      reason: 'The cheque bounced',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "This lease's deposit moved to its renewal (from 2026-12-01), so money collected for it can't be reversed here. If it never arrived, raise a charge on the renewal for it.",
    });
    expect(await stateOf(chain.depositInvoice)).toEqual(['PAID', DEPOSIT]);
    await expectBothConsistent(chain.oldId, chain.renewalId);
  });
});

describe('archiving a roommate who left at the renewal', () => {
  it('waits until the old lease`s last day: refused on 20 Nov, allowed on 30 Nov', async () => {
    const chain = await renewedLease({ novemberPaid: 3_100_000, rahulLeaves: true });
    await chain.activate();

    const early = await api(chain.owner).post(`/tenants/${chain.rahul}/archive`, {});
    expect(early.status).toBe(409);
    expect(early.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have a last day still to come: flat 101 (until 2026-11-30). First wait until their last day has passed.",
    });

    // On the last day itself, as `end` would let the Owner record today as the last day.
    await chain.moveClockTo(new Date('2026-11-30T06:30:00.000Z'));
    const res = await api(chain.owner).post(`/tenants/${chain.rahul}/archive`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
