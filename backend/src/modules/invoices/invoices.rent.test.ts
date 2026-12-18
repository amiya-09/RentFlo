import { describe, expect, it } from 'vitest';
import { addDays, daysInMonth, fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { INT32_MAX } from '../../lib/validation.js';
import { rentForMonth, roundHalfUp, type RentInput } from './invoices.rent.js';
import { checkLines } from './invoices.rules.js';

// Piece 21: rent for a month (SPEC rule 2, ARCHITECTURE §4.1), as a pure function. Billing
// and proration logic, so CHARGE-level care: every case here is a rule from the SPEC.

const RENT = 3_100_000; // ₹31,000, ARCHITECTURE's example

function lease(startDate: string, moveOutDate: string | null = null, rent = RENT): RentInput {
  return {
    startDate: fromDateOnly(startDate),
    moveOutDate: moveOutDate === null ? null : fromDateOnly(moveOutDate),
    monthlyRentPaise: rent,
  };
}

// The result in plain values, easy to compare.
function bill(input: RentInput, month: string) {
  const result = rentForMonth(input, fromDateOnly(`${month}-01`));
  if (!result.billable) {
    return result;
  }
  return {
    period: [toDateOnly(result.period.start), toDateOnly(result.period.end)],
    days: [result.period.daysBilled, result.period.daysInMonth],
    lines: result.lines.map((line) => [line.kind, line.amountPaise, line.description]),
    total: result.totalPaise,
  };
}

// The oracle: round half up of rent × days ÷ daysInMonth, in BigInt (exact at any size).
function oracle(rent: number, days: number, monthDays: number): number {
  const product = BigInt(rent) * BigInt(days);
  const d = BigInt(monthDays);
  const whole = product / d; // BigInt division truncates, exact for non-negatives
  const remainder = product % d;
  return Number(2n * remainder >= d ? whole + 1n : whole);
}

describe('rentForMonth: full months', () => {
  it('bills exactly the rent, as one line, whatever the month`s length', () => {
    for (const [month, monthDays] of [
      ['2026-12', 31],
      ['2026-11', 30],
      ['2027-02', 28],
      ['2028-02', 29], // leap year
    ] as const) {
      expect(bill(lease('2026-01-01'), month)).toEqual({
        period: [`${month}-01`, `${month}-${monthDays}`],
        days: [monthDays, monthDays],
        lines: [['RENT', RENT, expect.stringMatching(/^Rent — \w+ \d{4}$/)]],
        total: RENT,
      });
    }
    expect(bill(lease('2026-01-01'), '2026-12')).toMatchObject({
      lines: [['RENT', RENT, 'Rent — December 2026']],
    });
  });
});

describe('rentForMonth: part months', () => {
  it('bills from the move-in day, inclusive (ARCHITECTURE §2.8`s example)', () => {
    expect(bill(lease('2026-10-12'), '2026-10')).toEqual({
      period: ['2026-10-12', '2026-10-31'],
      days: [20, 31],
      lines: [
        ['RENT', 3_100_000, 'Rent — October 2026'],
        ['PRORATION_ADJUSTMENT', -1_100_000, 'Move-in 12 Oct: 20 of 31 days billed'],
      ],
      total: 2_000_000,
    });
  });

  it('bills to the move-out day, inclusive', () => {
    expect(bill(lease('2026-01-01', '2026-12-10'), '2026-12')).toEqual({
      period: ['2026-12-01', '2026-12-10'],
      days: [10, 31],
      lines: [
        ['RENT', RENT, 'Rent — December 2026'],
        ['PRORATION_ADJUSTMENT', -2_100_000, 'Move-out 10 Dec: 10 of 31 days billed'],
      ],
      total: 1_000_000,
    });
  });

  it('bills a lease that starts and ends inside the month', () => {
    expect(bill(lease('2026-12-12', '2026-12-20'), '2026-12')).toEqual({
      period: ['2026-12-12', '2026-12-20'],
      days: [9, 31],
      lines: [
        ['RENT', RENT, 'Rent — December 2026'],
        [
          'PRORATION_ADJUSTMENT',
          -2_200_000,
          'Move-in 12 Dec, move-out 20 Dec: 9 of 31 days billed',
        ],
      ],
      total: 900_000,
    });
  });

  it('uses February`s real length, in leap and other years', () => {
    // 2027: 14 of 28 days (15th to 28th) is exactly half.
    expect(bill(lease('2027-02-15', null, 2_800_000), '2027-02')).toMatchObject({
      days: [14, 28],
      total: 1_400_000,
    });
    // 2028: 15 of 29 days (15th to 29th).
    expect(bill(lease('2028-02-15', null, 2_900_000), '2028-02')).toMatchObject({
      days: [15, 29],
      total: 1_500_000,
    });
    // Moving in on 29 Feb 2028 bills that one day.
    expect(bill(lease('2028-02-29', null, 2_900_000), '2028-02')).toMatchObject({
      period: ['2028-02-29', '2028-02-29'],
      days: [1, 29],
      total: 100_000,
    });
  });

  it('bills one day at either edge of the month', () => {
    expect(bill(lease('2026-12-31'), '2026-12')).toMatchObject({
      period: ['2026-12-31', '2026-12-31'],
      days: [1, 31],
      total: 100_000,
    });
    expect(bill(lease('2026-01-01', '2026-12-01'), '2026-12')).toMatchObject({
      period: ['2026-12-01', '2026-12-01'],
      days: [1, 31],
      total: 100_000,
    });
  });
});

describe('rentForMonth: rounding', () => {
  it('rounds half up, on whole numbers', () => {
    // 1,000,005 × 15 ÷ 30 = 500,002.5 exactly: a tie, rounded up.
    expect(bill(lease('2026-11-16', null, 1_000_005), '2026-11')).toMatchObject({
      days: [15, 30],
      total: 500_003,
    });
    // 1,000,000 × 20 ÷ 31 = 645,161.29…: down.
    expect(bill(lease('2026-12-12', null, 1_000_000), '2026-12')).toMatchObject({
      total: 645_161,
    });
    // 1,000,000 × 10 ÷ 31 = 322,580.64…: up.
    expect(bill(lease('2026-01-01', '2026-12-10', 1_000_000), '2026-12')).toMatchObject({
      total: 322_581,
    });
    expect(roundHalfUp(5, 2)).toBe(3);
    expect(roundHalfUp(4, 3)).toBe(1);
    expect(roundHalfUp(31, 31)).toBe(1);
  });

  it('is exact for a rent at the Int32 maximum (no overflow in rent × days)', () => {
    expect(bill(lease('2026-01-01', null, INT32_MAX), '2026-12')).toMatchObject({
      lines: [['RENT', INT32_MAX, 'Rent — December 2026']],
      total: INT32_MAX,
    });
    const partial = rentForMonth(lease('2026-12-12', null, INT32_MAX), fromDateOnly('2026-12-01'));
    expect(partial).toMatchObject({ billable: true, totalPaise: oracle(INT32_MAX, 20, 31) });
    expect(oracle(INT32_MAX, 20, 31)).toBe(1_385_473_321); // 42,949,672,940 ÷ 31 = …320.6
  });
});

describe('rentForMonth: months with nothing to bill', () => {
  it('says why: before the start, after the move-out, or a total that rounds to zero', () => {
    expect(bill(lease('2027-01-01'), '2026-12')).toEqual({
      billable: false,
      reason: 'BEFORE_START',
    });
    expect(bill(lease('2026-01-01', '2026-11-30'), '2026-12')).toEqual({
      billable: false,
      reason: 'AFTER_MOVE_OUT',
    });
    // 10 paise × 1 ÷ 31 = 0.32 paise.
    expect(bill(lease('2026-12-31', null, 10), '2026-12')).toEqual({
      billable: false,
      reason: 'NOTHING_DUE',
    });
  });

  it('a lease backed out before a mid-month start: nothing lived, so after the move-out', () => {
    // Moving in on 15 Dec, backed out: the last day is 14 Dec (piece 28d). Without the guard,
    // 15 → 14 Dec is 0 days, ₹0, NOTHING_DUE: the right amount for the wrong reason.
    expect(bill(lease('2026-12-15', '2026-12-14'), '2026-12')).toEqual({
      billable: false,
      reason: 'AFTER_MOVE_OUT',
    });
    expect(bill(lease('2026-12-15', '2026-12-14'), '2027-01')).toEqual({
      billable: false,
      reason: 'AFTER_MOVE_OUT',
    });
  });

  it('a lease backed out before a start on the 1st: every month is after the move-out', () => {
    for (const month of ['2026-12', '2027-01']) {
      expect(bill(lease('2026-12-01', '2026-11-30'), month), month).toEqual({
        billable: false,
        reason: 'AFTER_MOVE_OUT',
      });
    }
    expect(bill(lease('2026-12-01', '2026-11-30'), '2026-11')).toEqual({
      billable: false,
      reason: 'BEFORE_START',
    });
  });

  it('refuses a month that isn`t given as its 1st (a bug in the caller)', () => {
    expect(() => rentForMonth(lease('2026-01-01'), fromDateOnly('2026-12-02'))).toThrow(
      'A month starts on the 1st',
    );
  });
});

describe('rentForMonth: every month, every move-in day', () => {
  it('matches the exact formula, and its lines add up and pass the line rules', () => {
    let cases = 0;
    for (const rent of [1_000_000, 2_345_678, INT32_MAX]) {
      for (let year = 2026; year <= 2028; year += 1) {
        for (let m = 1; m <= 12; m += 1) {
          const month = `${year}-${String(m).padStart(2, '0')}`;
          const first = fromDateOnly(`${month}-01`);
          const monthDays = daysInMonth(first);
          for (let day = 1; day <= monthDays; day += 1) {
            const result = rentForMonth(
              lease(toDateOnly(addDays(first, day - 1)), null, rent),
              first,
            );
            if (!result.billable) {
              throw new Error(`${month} day ${day} not billable`);
            }
            const daysBilled = monthDays - day + 1;
            expect(result.period.daysBilled).toBe(daysBilled);
            expect(result.totalPaise).toBe(oracle(rent, daysBilled, monthDays));
            expect(checkLines('RENT', result.lines)).toBe(result.totalPaise);
            expect(result.lines).toHaveLength(day === 1 ? 1 : 2);
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBe(3 * (365 + 365 + 366));
  });
});
