import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { moneyWorld, ownerPosts, summaryOf } from '../../test/analyticsHelpers.js';
import { DEPOSIT, settlementLease } from '../../test/depositHelpers.js';
import { fakeRazorpay } from '../../test/fakeRazorpay.js';
import { addPendingPayment } from '../../test/invoiceHelpers.js';
import { capture } from '../../test/onlinePaymentHelpers.js';
import { finish, throughRazorpay } from '../../test/razorpayRefundHelpers.js';
import { cashSummary, incomeSummary } from './analytics.service.js';
import { readCash, readHeldChange, readIncome, sumPaise } from './money.js';
import type { Period } from './period.js';

// Cash and income (group H, decision "Income" of the approved plan). NOW is 12:00 on 17 Dec 2026
// in India. Amounts are read in paise: 1_500_000 is ₹15,000.

vi.mock('../../lib/razorpay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/razorpay.js')>();
  const { fakeRazorpay: fake } = await import('../../test/fakeRazorpay.js');
  return { ...actual, razorpay: fake };
});

const IST = 'Asia/Kolkata';
const at = (moment: string) => vi.setSystemTime(new Date(moment));

beforeEach(() => {
  fakeRazorpay.reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2026-12-17T12:00:00+05:30');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const days = (from: string, to: string): Period => ({
  from: fromDateOnly(from),
  to: fromDateOnly(to),
});

async function figures(period: Period, timezone = IST) {
  const cash = cashSummary(await readCash(prisma, period, timezone));
  const income = incomeSummary(await readIncome(prisma, period, timezone));
  return { cash, income, held: await readHeldChange(prisma, period) };
}

describe('income and credit notes: the three examples', () => {
  it('rent 15,000, credit note 5,000, paid 10,000: income 10,000', async () => {
    const { rent, creditNote, pay } = await moneyWorld();
    const december = await rent('2026-12');
    await creditNote(december, 500_000);
    // Nothing earned yet, and nothing given back: the tenant only owes less.
    expect((await summaryOf()).income).toEqual({
      totalPaise: 0,
      rentPaise: 0,
      chargesPaise: 0,
      creditNotesPaise: 0,
    });
    await pay(december, 1_000_000, '2026-12-17');
    expect((await summaryOf()).income).toEqual({
      totalPaise: 1_000_000,
      rentPaise: 1_000_000,
      chargesPaise: 0,
      creditNotesPaise: 0,
    });
  });

  it('paid 15,000 first, then credit note 5,000: income 10,000', async () => {
    const { rent, creditNote, pay } = await moneyWorld();
    const december = await rent('2026-12');
    await pay(december, 1_500_000, '2026-12-17');
    await creditNote(december, 500_000);
    expect((await summaryOf()).income).toEqual({
      totalPaise: 1_000_000,
      rentPaise: 1_500_000,
      chargesPaise: 0,
      creditNotesPaise: -500_000, // money earned, and now owed back as credit
    });
  });

  it('and 15,000 once that credit pays another invoice', async () => {
    const { rent, creditNote, pay, charge } = await moneyWorld();
    const december = await rent('2026-12');
    await pay(december, 1_500_000, '2026-12-17');
    await creditNote(december, 500_000);
    await charge(500_000); // the credit pays it as it's issued
    const { income, cash } = await summaryOf();
    expect(income).toEqual({
      totalPaise: 1_500_000,
      rentPaise: 1_500_000,
      chargesPaise: 500_000,
      creditNotesPaise: -500_000,
    });
    expect(cash.receivedPaise).toBe(1_500_000);
  });
});

describe('income and credit notes: the edges', () => {
  it('a note for more than was still owed: only the rest became credit', async () => {
    const { rent, creditNote, pay } = await moneyWorld();
    const december = await rent('2026-12');
    await pay(december, 1_200_000, '2026-12-17'); // ₹3,000 still owed
    await creditNote(december, 500_000);
    expect((await summaryOf()).income).toMatchObject({
      totalPaise: 1_000_000, // 12,000 − the 2,000 that became credit
      rentPaise: 1_200_000,
      creditNotesPaise: -200_000,
    });
  });

  it('two notes on one unpaid invoice', async () => {
    const { rent, creditNote, pay } = await moneyWorld();
    const december = await rent('2026-12');
    await creditNote(december, 100_000);
    await creditNote(december, 200_000);
    await pay(december, 1_200_000, '2026-12-17');
    expect((await summaryOf()).income).toMatchObject({
      totalPaise: 1_200_000,
      rentPaise: 1_200_000,
      creditNotesPaise: 0,
    });
  });

  it('a note counts in the month it was issued, the credit in the month it pays something', async () => {
    const { rent, creditNote, pay } = await moneyWorld();
    const december = await rent('2026-12');
    await pay(december, 1_500_000, '2026-12-17');
    await creditNote(december, 500_000);
    at('2027-01-05T12:00:00+05:30');
    const january = await billJanuary();
    expect(january.status).toBe('PARTIALLY_PAID');
    expect((await summaryOf('2026-12')).income.totalPaise).toBe(1_000_000);
    expect((await summaryOf('2027-01')).income.totalPaise).toBe(500_000);
  });

  it('undoing the CREDIT payment of a note makes the note credit after all', async () => {
    const { rent, creditNote, leaseId } = await moneyWorld();
    const december = await rent('2026-12');
    await creditNote(december, 500_000);
    const credit = await prisma.payment.findFirstOrThrow({ where: { method: 'CREDIT' } });
    await ownerPosts(`/payments/${credit.id}/reverse`, { reason: 'Keep it for January' }, 200);
    expect(
      (await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).creditBalancePaise,
    ).toBe(500_000);
    // Nothing came in, and the Owner owes the tenant ₹5,000.
    const { income, heldChange, cash } = await summaryOf();
    expect(income.totalPaise).toBe(-500_000);
    expect(heldChange.creditPaise).toBe(500_000);
    expect(cash.receivedPaise).toBe(0);
  });

  it('credit still unused is no income', async () => {
    const { rent, pay } = await moneyWorld();
    await pay(await rent('2026-12'), 1_800_000, '2026-12-17');
    const { income, cash, heldChange } = await summaryOf();
    expect(income.totalPaise).toBe(1_500_000);
    expect(cash).toMatchObject({ receivedPaise: 1_800_000, creditPaise: 300_000 });
    expect(heldChange).toEqual({ creditPaise: 300_000, depositsPaise: 0 });
  });
});

// January's rent, issued through the real endpoint so waiting credit pays part of it.
async function billJanuary() {
  const { id } = await prisma.lease.findFirstOrThrow();
  return (await ownerPosts('/invoices/generate', { leaseId: id, month: '2027-01' })).invoice;
}

describe('a reversal counts in the month it was made', () => {
  it('November’s figures stay as they were, and December is lower', async () => {
    const { rent, pay, reverse } = await moneyWorld();
    const november = await rent('2026-11');
    at('2026-11-20T12:00:00+05:30');
    const payment = await pay(november, 1_500_000, '2026-11-20');
    const before = await summaryOf('2026-11');
    at('2026-12-17T12:00:00+05:30');
    await reverse(payment);
    const after = await summaryOf('2026-11');
    expect(after.income).toEqual(before.income);
    expect(after.cash).toEqual(before.cash);
    const december = await summaryOf('2026-12');
    expect(december.income.totalPaise).toBe(-1_500_000);
    expect(december.cash.receivedPaise).toBe(-1_500_000);
  });

  it('made and undone in one month, it leaves nothing', async () => {
    const { rent, pay, reverse } = await moneyWorld();
    await reverse(await pay(await rent('2026-12'), 1_500_000, '2026-12-03'));
    const { income, cash } = await summaryOf();
    expect(income.totalPaise).toBe(0);
    expect(cash.receivedPaise).toBe(0);
  });
});

describe('midnight at a month’s end, in the Owner’s time zone', () => {
  // The same two moments: half past midnight in India is still New Year's Eve in UTC.
  const BEFORE = '2026-12-31T23:59:30+05:30';
  const AFTER = '2027-01-01T00:00:30+05:30';

  it.each([
    [BEFORE, 1_500_000, 0],
    [AFTER, 0, 1_500_000],
  ])('an online payment at %s', async (moment, december, january) => {
    const { rent, priya } = await moneyWorld();
    const paymentId = await addPendingPayment(await rent('2026-12'), 1_500_000, priya);
    at('2027-01-01T09:00:00+05:30'); // Razorpay tells us in the morning
    expect((await capture(paymentId, { paidAt: new Date(moment) })).outcome).toBe('APPLIED');
    const [dec, jan] = [await summaryOf('2026-12'), await summaryOf('2027-01')];
    expect([dec.cash.receivedPaise, jan.cash.receivedPaise]).toEqual([december, january]);
    expect([dec.income.totalPaise, jan.income.totalPaise]).toEqual([december, january]);
  });

  it.each([
    [BEFORE, -1_500_000, 0],
    [AFTER, 0, -1_500_000],
  ])('a reversal at %s', async (moment, december, january) => {
    const { rent, pay, reverse } = await moneyWorld();
    const payment = await pay(await rent('2026-11'), 1_500_000, '2026-11-20');
    at(moment);
    await reverse(payment);
    at('2027-01-01T09:00:00+05:30');
    const [dec, jan] = [await summaryOf('2026-12'), await summaryOf('2027-01')];
    expect([dec.cash.receivedPaise, jan.cash.receivedPaise]).toEqual([december, january]);
    expect([dec.income.totalPaise, jan.income.totalPaise]).toEqual([december, january]);
  });

  it('"this month" is the Owner’s too, and so is another zone’s midnight', async () => {
    await moneyWorld();
    at(BEFORE);
    expect((await summaryOf()).month).toBe('2026-12');
    at(AFTER);
    expect((await summaryOf()).month).toBe('2027-01');
    await prisma.$transaction((tx) =>
      tx.appSettings.create({
        data: { id: 1, businessName: 'B', businessAddress: 'A', timezone: 'America/New_York' },
      }),
    );
    expect((await summaryOf()).month).toBe('2026-12'); // half past one in the afternoon there
  });
});

// Cash received − refunds = income + the change in credit held + the change in deposits held.
// For the month, for every single day of it, and for the days up to each one.
async function expectReconciled(from: string, to: string) {
  const whole = days(from, to);
  const check = async (period: Period) => {
    const { cash, income, held } = await figures(period);
    const label = `${toDateOnly(period.from)} to ${toDateOnly(period.to)}`;
    expect(cash.receivedPaise - cash.refundedPaise, label).toBe(
      income.totalPaise + held.creditPaise + held.depositsPaise,
    );
    expect(cash.rentAndChargesPaise + cash.depositsPaise + cash.creditPaise, label).toBe(
      cash.receivedPaise,
    );
    expect(income.rentPaise + income.chargesPaise + income.creditNotesPaise, label).toBe(
      income.totalPaise,
    );
    return { cash, income, held };
  };
  for (let day = whole.from; day <= whole.to; day = addDays(day, 1)) {
    await check({ from: day, to: day });
    await check({ from: whole.from, to: day });
  }
  return check(whole);
}

describe('cash received and income reconcile', () => {
  it('through a whole move-out: overpaid, credited, reversed, deducted, refunded, undone', async () => {
    const s = await settlementLease({ decemberPaid: false, roommate: true });
    const pay = async (invoiceId: string, amountPaise: number, paidOn: string) =>
      (
        await ownerPosts(`/invoices/${invoiceId}/payments`, {
          method: 'UPI_DIRECT',
          amountPaise,
          paidOn,
          payerTenantId: s.priya,
          requestId: crypto.randomUUID(),
        })
      ).payment.id as string;

    at('2026-12-05T12:00:00+05:30');
    const damage = await ownerPosts('/invoices', {
      leaseId: s.leaseId,
      lines: [{ kind: 'OTHER', description: 'Door', amountPaise: 250_000 }],
    });
    const typo = await pay(damage.invoice.id, 250_000, '2026-12-04');
    at('2026-12-08T12:00:00+05:30');
    await ownerPosts(`/payments/${typo}/reverse`, { reason: 'Another flat' }, 200);
    await pay(s.december, 1_000_000, '2026-12-07');
    at('2026-12-10T12:00:00+05:30');
    // November was paid, so this becomes credit, and the credit pays the oldest unpaid ones.
    const note = await ownerPosts(`/invoices/${s.november}/credit-notes`, {
      amountPaise: 300_000,
      reason: 'No water',
    });
    expect(note.credit.applied.length).toBeGreaterThan(0);
    at('2026-12-14T12:00:00+05:30');
    await pay(s.december, 900_000, '2026-12-12'); // more than is left: the rest is credit

    at('2026-12-17T12:00:00+05:30');
    const ended = await ownerPosts(`/leases/${s.leaseId}/end`, { moveOutDate: '2026-12-17' }, 200);
    expect(ended.lease.status).toBe('ENDED');
    const final = await ownerPosts('/invoices', {
      leaseId: s.leaseId,
      lines: [{ kind: 'OTHER', description: 'Paint', amountPaise: 700_000 }],
    });
    const depositId = await s.depositId();
    await ownerPosts(`/deposits/${depositId}/deductions`, {
      invoiceId: final.invoice.id,
      amountPaise: 700_000,
      requestId: crypto.randomUUID(),
    });
    const wrong = await ownerPosts(`/deposits/${depositId}/refunds`, s.refundBody(100_000));
    at('2026-12-19T12:00:00+05:30');
    await ownerPosts(
      `/deposits/${depositId}/refunds/${wrong.refundId}/reverse`,
      { reason: 'It bounced' },
      200,
    );
    const left = (await prisma.deposit.findUniqueOrThrow({ where: { id: depositId } }))
      .balancePaise;
    await ownerPosts(
      `/deposits/${depositId}/refunds`,
      s.refundBody(left, { paidOn: '2026-12-19', payeeTenantId: s.rahul }),
    );
    await ownerPosts(`/deposits/${depositId}/settle`, {}, 200);

    const { cash, income, held } = await expectReconciled('2026-11-28', '2026-12-31');
    // Everything has been given back or earned, so nothing is held any more, and the figures
    // are what one can count by hand.
    const stillHeld = await prisma.creditTransaction.aggregate({ _sum: { amountPaise: true } });
    expect(held.creditPaise).toBe(stillHeld._sum.amountPaise);
    expect(held.depositsPaise).toBe(0);
    expect(cash.receivedPaise).toBe(3_100_000 + DEPOSIT + 1_000_000 + 900_000);
    expect(cash.refundedPaise).toBe(left);
    expect(income.totalPaise).toBe(cash.receivedPaise - left - held.creditPaise);
  });

  it('a Razorpay refund that failed after the deposit was settled: back as credit', async () => {
    const s = await settlementLease({ decemberPaid: false });
    const source = await addPendingPayment(s.december, 1_700_000, s.priya);
    await capture(source);
    await s.end();
    const refund = await s.refund(DEPOSIT);
    const refundId = await throughRazorpay('DEPOSIT', refund, source, {
      state: 'PROCESSED' as const,
      processedAt: new Date(),
      razorpayRefundId: 'rfnd_1',
    });
    expect((await s.settle()).status).toBe(200);
    at('2026-12-20T12:00:00+05:30');
    expect(
      (await finish(refundId, { status: 'failed', razorpayRefundId: 'rfnd_1', reason: 'Closed' }))
        .outcome,
    ).not.toBe('UNCHANGED');
    const { cash, held } = await expectReconciled('2026-11-28', '2026-12-31');
    expect(cash.refundedPaise).toBe(0);
    expect(held).toEqual({ creditPaise: DEPOSIT, depositsPaise: 0 });
  });

  it('entries of the deposit are cash but never income', async () => {
    await settlementLease(); // the deposit, November and December, all paid on 1 December
    const { cash, income, held } = await figures(days('2026-12-01', '2026-12-31'));
    expect(cash).toMatchObject({ depositsPaise: DEPOSIT, creditPaise: 0 });
    expect(held.depositsPaise).toBe(DEPOSIT);
    expect(income.totalPaise).toBe(cash.receivedPaise - DEPOSIT);
    const entries = await readCash(prisma, days('2026-12-01', '2026-12-31'), IST);
    expect(sumPaise(entries)).toBe(cash.receivedPaise);
  });
});
