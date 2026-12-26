import { describe, expect, it } from 'vitest';
import { firstDayOfMonth, fromDateOnly, toMonthString } from '../../lib/dates.js';
import { generationDayHasCome, monthsDue, previousMonth } from './billing.rules.js';

// The monthly job's calendar rules (pieces 23 and 50), as pure functions. The filters built on
// them are tested against Postgres in monthlyBilling.test.ts and leases.rentUnbilled.routes.test.ts.

const day = fromDateOnly;
const months = (today: string, generationDay: number) =>
  monthsDue(day(today), generationDay).map(toMonthString);

describe('generationDayHasCome', () => {
  it('from the generation day itself to the end of the month', () => {
    const come = [4, 5, 6, 31].map((d) =>
      generationDayHasCome(day(`2026-12-${String(d).padStart(2, '0')}`), 5),
    );
    expect(come).toEqual([false, true, true, true]);
    expect(generationDayHasCome(day('2027-01-01'), 1)).toBe(true);
  });
});

describe('previousMonth', () => {
  it('is the month before, across a year end and out of a long month', () => {
    const before = (month: string) => previousMonth(day(month)).toISOString().slice(0, 10);
    expect(before('2026-12-01')).toBe('2026-11-01');
    expect(before('2027-01-01')).toBe('2026-12-01');
    expect(before('2027-03-01')).toBe('2027-02-01');
  });
});

describe('monthsDue', () => {
  it('last month always; this month from the generation day', () => {
    expect(months('2026-12-04', 5)).toEqual(['2026-11']);
    expect(months('2026-12-05', 5)).toEqual(['2026-11', '2026-12']);
    expect(months('2026-12-31', 5)).toEqual(['2026-11', '2026-12']);
  });

  it('at a month end and a year end', () => {
    expect(months('2026-12-31', 1)).toEqual(['2026-11', '2026-12']);
    expect(months('2027-01-01', 1)).toEqual(['2026-12', '2027-01']); // generation day 1: due at once
    expect(months('2027-01-01', 5)).toEqual(['2026-12']);
    expect(months('2028-02-29', 28)).toEqual(['2028-01', '2028-02']); // a leap day
    expect(months('2028-03-01', 28)).toEqual(['2028-02']);
  });

  it('gives first days of months, which is what the invoice filter needs', () => {
    for (const month of monthsDue(day('2026-12-31'), 5)) {
      expect(month).toEqual(firstDayOfMonth(month));
    }
  });
});
