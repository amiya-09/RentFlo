import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  daysFrom,
  daysInMonth,
  firstDayOfMonth,
  fromDateOnly,
  lastDayOfMonth,
  monthLabel,
  monthSchema,
  renewalEnd,
  shortDayLabel,
  toDateOnly,
  toMonthString,
  todayIn,
} from './dates.js';

// Pure date helpers. Instants are passed in, so no fake clock is needed.

const day = (iso: string) => toDateOnly(todayIn(TZ.IST, new Date(iso)));
const TZ = {
  IST: 'Asia/Kolkata', // UTC+5:30
  NEW_YORK: 'America/New_York', // UTC−5 in December
  KIRITIMATI: 'Pacific/Kiritimati', // UTC+14
};

describe('todayIn', () => {
  it("gives the calendar day in the zone, not the UTC or the machine's day", () => {
    // IST midnight is 18:30 UTC the day before.
    expect(day('2026-12-09T18:29:59.999Z')).toBe('2026-12-09');
    expect(day('2026-12-09T18:30:00.000Z')).toBe('2026-12-10');
    expect(day('2026-12-31T18:30:00.000Z')).toBe('2027-01-01'); // a new year in India first

    // Behind UTC: 02:00 UTC on the 10th is still 21:00 on the 9th in New York.
    const ny = todayIn(TZ.NEW_YORK, new Date('2026-12-10T02:00:00Z'));
    expect(toDateOnly(ny)).toBe('2026-12-09');
    // Far ahead: 10:00 UTC on the 9th is already midnight on the 10th in Kiritimati.
    const kiritimati = todayIn(TZ.KIRITIMATI, new Date('2026-12-09T10:00:00Z'));
    expect(toDateOnly(kiritimati)).toBe('2026-12-10');

    // Always UTC midnight of that day, so it compares with stored DATE values.
    expect(todayIn(TZ.IST, new Date('2026-12-09T20:00:00Z')).toISOString()).toBe(
      '2026-12-10T00:00:00.000Z',
    );
  });
});

describe('addDays, daysFrom and fromDateOnly', () => {
  it('count calendar days across month, leap-day and year ends', () => {
    const add = (start: string, n: number) => toDateOnly(addDays(fromDateOnly(start), n));
    expect(add('2028-02-28', 1)).toBe('2028-02-29');
    expect(add('2028-02-28', 2)).toBe('2028-03-01');
    expect(add('2026-02-28', 1)).toBe('2026-03-01');
    expect(add('2026-12-31', 1)).toBe('2027-01-01');
    expect(add('2026-01-01', -1)).toBe('2025-12-31');
    expect(add('2026-12-10', 30)).toBe('2027-01-09');

    expect(daysFrom(fromDateOnly('2026-12-10'), fromDateOnly('2027-01-09'))).toBe(30);
    expect(daysFrom(fromDateOnly('2026-12-10'), fromDateOnly('2026-12-10'))).toBe(0);
    expect(daysFrom(fromDateOnly('2026-12-10'), fromDateOnly('2026-12-01'))).toBe(-9);

    expect(fromDateOnly('2026-07-01').toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });
});

describe('addMonths', () => {
  const plus = (from: string, months: number) => toDateOnly(addMonths(fromDateOnly(from), months));

  it('keeps the day of the month, or clamps to the last day of a shorter month', () => {
    expect(plus('2026-01-15', 1)).toBe('2026-02-15');
    expect(plus('2026-01-31', 1)).toBe('2026-02-28');
    expect(plus('2028-01-31', 1)).toBe('2028-02-29'); // leap year
    expect(plus('2026-03-31', 1)).toBe('2026-04-30');
    expect(plus('2026-12-01', 11)).toBe('2027-11-01'); // over the year end
    expect(plus('2026-11-30', 14)).toBe('2028-01-30');
    expect(plus('2027-03-31', -1)).toBe('2027-02-28'); // backwards
    expect(plus('2027-01-15', -13)).toBe('2025-12-15');
  });
});

describe('renewalEnd', () => {
  const end = (start: string, finish: string, newStart: string) =>
    toDateOnly(
      renewalEnd(
        { startDate: fromDateOnly(start), endDate: fromDateOnly(finish) },
        fromDateOnly(newStart),
      ),
    );

  it('keeps a term of whole months in whole months', () => {
    // 11 months: 333 days in 2026, but the same 11 months from December are 334 days.
    expect(end('2026-01-01', '2026-11-30', '2026-12-01')).toBe('2027-10-31');
    expect(end('2026-07-01', '2027-06-30', '2027-07-01')).toBe('2028-06-30'); // 12 months
    expect(end('2026-03-15', '2026-04-14', '2026-12-20')).toBe('2027-01-19'); // 1 month, mid-month
  });

  it('keeps the number of days for a term that is not whole months', () => {
    expect(end('2026-01-01', '2026-11-20', '2026-11-21')).toBe('2027-10-10'); // 324 days, both ends
    expect(end('2026-06-10', '2026-06-10', '2026-12-01')).toBe('2026-12-01'); // a one-day term
  });
});

describe('monthSchema', () => {
  it('takes YYYY-MM and turns it into the 1st of that month', () => {
    expect(toDateOnly(monthSchema.parse('2026-12'))).toBe('2026-12-01');
    expect(toDateOnly(monthSchema.parse('2000-01'))).toBe('2000-01-01');
    expect(toDateOnly(monthSchema.parse('2099-12'))).toBe('2099-12-01');
  });

  it('rejects anything else', () => {
    for (const month of [
      '2026-13',
      '2026-00',
      '2026-1',
      '26-12',
      '2026-12-01',
      '1999-12',
      '2100-01',
      '',
      202612,
    ]) {
      expect(monthSchema.safeParse(month).success, String(month)).toBe(false);
    }
  });
});

describe('month helpers', () => {
  it('know each month`s length, February in leap years included', () => {
    const cases: [string, number][] = [
      ['2026-12-15', 31],
      ['2026-11-30', 30],
      ['2027-02-01', 28],
      ['2028-02-10', 29],
      ['2100-02-01', 28], // divisible by 100, not by 400: not a leap year
    ];
    for (const [day, length] of cases) {
      const date = fromDateOnly(day);
      expect(daysInMonth(date), day).toBe(length);
      expect(toDateOnly(firstDayOfMonth(date))).toBe(`${day.slice(0, 7)}-01`);
      expect(toDateOnly(lastDayOfMonth(date))).toBe(`${day.slice(0, 7)}-${length}`);
    }
  });

  it('label months and days in fixed English, and give back YYYY-MM', () => {
    expect(monthLabel(fromDateOnly('2026-12-01'))).toBe('December 2026');
    expect(monthLabel(fromDateOnly('2027-01-31'))).toBe('January 2027');
    expect(shortDayLabel(fromDateOnly('2026-12-05'))).toBe('5 Dec');
    expect(toMonthString(fromDateOnly('2026-02-28'))).toBe('2026-02');
  });
});
