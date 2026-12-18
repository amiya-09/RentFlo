import { describe, expect, it } from 'vitest';
import { fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { planMoveOut, shortfallOf, type BilledRent, type MoveOutPlan } from './leases.moveOut.js';

// The final month's maths, with no database. Rent is ₹31,000, so ₹1,000 a day in a 31-day
// month. The lease starts on 1 October 2026.

const RENT = 3_100_000;
const lease = { startDate: fromDateOnly('2026-10-01'), monthlyRentPaise: RENT };

function billed(from: string, to: string, more: Partial<BilledRent> = {}): BilledRent {
  return {
    id: `invoice ${from}`,
    number: `INV ${from.slice(0, 7)}`,
    status: 'PAID',
    periodStart: fromDateOnly(from),
    periodEnd: fromDateOnly(to),
    totalPaise: RENT,
    creditedPaise: 0,
    ...more,
  };
}
const OCT = billed('2026-10-01', '2026-10-31');
const NOV = billed('2026-11-01', '2026-11-30');
const DEC = billed('2026-12-01', '2026-12-31');

function plan(
  lastDay: string,
  rentInvoices: BilledRent[],
  { noticed, of = lease }: { noticed?: string; of?: typeof lease } = {},
): MoveOutPlan {
  return planMoveOut({
    lease: of,
    noticedLastDay: noticed === undefined ? null : fromDateOnly(noticed),
    lastDay: fromDateOnly(lastDay),
    rentInvoices,
  });
}

// What each kind of document comes to, in order, and which warnings there are.
function summary({ credits, invoices, warnings }: MoveOutPlan) {
  return {
    credits: credits.map((c) => [toDateOnly(c.month).slice(0, 7), c.amountPaise]),
    invoices: invoices.map((i) => [i.kind, i.description, i.amountPaise]),
    warnings: warnings.map((w) => w.code),
  };
}

describe('planMoveOut', () => {
  it('credits the unused days of a month billed in full, with a fixed reason', () => {
    expect(plan('2026-12-10', [OCT, NOV, DEC])).toEqual({
      credits: [
        {
          invoiceId: DEC.id,
          number: DEC.number,
          month: fromDateOnly('2026-12-01'),
          amountPaise: 2_100_000,
          alreadyCreditedPaise: 0,
          reason: 'Unused days after move-out on 2026-12-10 (21 of 31 days)',
        },
      ],
      invoices: [],
      warnings: [],
    });
  });

  it('does nothing when the month was billed to the last day, or that is the month`s end', () => {
    const toTheTenth = billed('2026-12-01', '2026-12-10', { totalPaise: 1_000_000 });
    const nothing = { credits: [], invoices: [], warnings: [] };
    expect(plan('2026-12-10', [OCT, NOV, toTheTenth], { noticed: '2026-12-10' })).toEqual(nothing);
    expect(plan('2026-12-31', [OCT, NOV, DEC])).toEqual(nothing);
  });

  it('leaves exactly the prorated rent, without rounding the unused days on their own', () => {
    const of = { ...lease, monthlyRentPaise: 15 }; // in a 30-day month: half a paisa a day
    const november = billed('2026-11-01', '2026-11-30', { totalPaise: 15 });
    const october = billed('2026-10-01', '2026-10-31', { totalPaise: 15 });
    // 1 day = 0.5 → 1 paisa. Crediting round(29 × 0.5 = 14.5) = 15 would leave ₹0.
    const { credits } = plan('2026-11-01', [october, november], { of });
    expect(credits.map((c) => c.amountPaise)).toEqual([14]);
  });

  it('credits whole months after the last day', () => {
    expect(summary(plan('2026-10-31', [OCT, NOV, DEC])).credits).toEqual([
      ['2026-11', RENT],
      ['2026-12', RENT],
    ]);
  });

  it('takes earlier credit notes off, and says so; never credits the same days twice', () => {
    const goodwill = { ...DEC, creditedPaise: 100_000 };
    expect(plan('2026-12-10', [OCT, NOV, goodwill]).credits).toMatchObject([
      {
        amountPaise: 2_000_000,
        alreadyCreditedPaise: 100_000,
        reason:
          'Unused days after move-out on 2026-12-10 (21 of 31 days), less ₹1,000 already credited',
      },
    ]);
    const byHand = { ...DEC, creditedPaise: 2_100_000 };
    expect(plan('2026-12-10', [OCT, NOV, byHand]).credits).toEqual([]);
  });

  it('never charges an earlier credit note back', () => {
    const goodwill = { ...NOV, creditedPaise: 500_000 };
    expect(summary(plan('2026-12-31', [OCT, goodwill, DEC]))).toEqual({
      credits: [],
      invoices: [],
      warnings: [],
    });
  });

  it('leaves a VOID month alone: it was waived', () => {
    const waived = { ...DEC, status: 'VOID' } as const;
    expect(summary(plan('2026-12-10', [OCT, NOV, waived]))).toEqual({
      credits: [],
      invoices: [],
      warnings: [],
    });
  });

  it('bills the last month when it has no invoice yet, to the last day', () => {
    expect(summary(plan('2026-12-10', [OCT, NOV]))).toEqual({
      credits: [],
      invoices: [['RENT', 'Rent — December 2026 (10 of 31 days)', 1_000_000]],
      warnings: [],
    });
  });

  it('charges the days a tenant stayed past the notice, with a fixed description', () => {
    const toTheTenth = billed('2026-12-01', '2026-12-10', { totalPaise: 1_000_000 });
    const stayed = (lastDay: string) =>
      summary(plan(lastDay, [OCT, NOV, toTheTenth], { noticed: '2026-12-10' }));
    expect(stayed('2026-12-15')).toEqual({
      credits: [],
      invoices: [['EXTRA_DAYS', 'Rent for 11 to 15 Dec 2026 (5 of 31 days)', 500_000]],
      warnings: ['MOVE_OUT_DIFFERS_FROM_NOTICE'],
    });
    expect(stayed('2026-12-11').invoices).toEqual([
      ['EXTRA_DAYS', 'Rent for 11 Dec 2026 (1 of 31 days)', 100_000],
    ]);
  });

  it('bills every month the job skipped when they stayed past it, oldest first', () => {
    const toTheTenth = billed('2026-10-01', '2026-10-10', { totalPaise: 1_000_000 });
    expect(summary(plan('2026-12-05', [toTheTenth], { noticed: '2026-10-10' })).invoices).toEqual([
      ['EXTRA_DAYS', 'Rent for 11 to 31 Oct 2026 (21 of 31 days)', 2_100_000],
      ['RENT', 'Rent — November 2026 (30 of 30 days)', RENT],
      ['RENT', 'Rent — December 2026 (5 of 31 days)', 500_000],
    ]);
  });

  it('only warns about a month cut short by a withdrawn notice: it may be charged already', () => {
    const toTheTenth = billed('2026-11-01', '2026-11-10', { totalPaise: 1_033_333 });
    const result = plan('2026-12-31', [OCT, toTheTenth, DEC]);
    expect(summary(result).invoices).toEqual([]);
    expect(result.warnings).toEqual([
      {
        code: 'MONTH_BILLED_SHORT',
        message:
          "INV 2026-11 billed November 2026 only to 10 Nov. Not billed: Rent for 11 to 30 Nov 2026 (20 of 30 days), ₹20,666.67. If you haven't charged for these days yet, raise a charge.",
      },
    ]);
  });

  it('names older months that never got an invoice, and does not bill them', () => {
    const early = { ...lease, startDate: fromDateOnly('2026-06-15') };
    const result = plan('2026-12-10', [OCT, NOV, DEC], { of: early });
    expect(summary(result).invoices).toEqual([]);
    expect(result.warnings).toEqual([
      {
        code: 'UNBILLED_MONTHS',
        message:
          "No rent was billed for June 2026, July 2026, August 2026 and 1 more. If it's still owed, generate them from the lease page.",
      },
    ]);
    expect(plan('2026-12-10', [NOV, DEC]).warnings[0]?.message).toBe(
      "No rent was billed for October 2026. If it's still owed, generate it from the lease page.",
    );
  });
});

describe('planMoveOut for tenants who backed out (piece 28d)', () => {
  // A lease from 1 Dec, backed out on its start day: the last day is 30 Nov.
  const december = { startDate: fromDateOnly('2026-12-01'), monthlyRentPaise: RENT };

  it('credits a month billed before the start in full, says why, and bills nothing', () => {
    const result = planMoveOut({
      lease: december,
      noticedLastDay: null,
      lastDay: fromDateOnly('2026-11-30'),
      rentInvoices: [DEC],
    });
    expect(result).toEqual({
      credits: [
        {
          invoiceId: DEC.id,
          number: DEC.number,
          month: fromDateOnly('2026-12-01'),
          amountPaise: RENT,
          alreadyCreditedPaise: 0,
          reason: 'Backed out before moving in on 2026-12-01 (31 of 31 days)',
        },
      ],
      invoices: [],
      warnings: [],
    });
  });

  it('with nothing billed yet, and a mid-month start, has nothing to do', () => {
    const result = planMoveOut({
      lease: { startDate: fromDateOnly('2026-12-15'), monthlyRentPaise: RENT },
      noticedLastDay: null,
      lastDay: fromDateOnly('2026-12-14'),
      rentInvoices: [],
    });
    expect(result).toEqual({ credits: [], invoices: [], warnings: [] });
  });
});

describe('shortfallOf', () => {
  it('counts to the month`s end when the lease goes on', () => {
    const toTheTenth = billed('2026-12-01', '2026-12-10', { totalPaise: 1_000_000 });
    expect(shortfallOf(lease, null, toTheTenth)).toEqual({
      amountPaise: 2_100_000,
      description: 'Rent for 11 to 31 Dec 2026 (21 of 31 days)',
    });
    expect(shortfallOf(lease, null, DEC)).toBeNull();
  });
});
