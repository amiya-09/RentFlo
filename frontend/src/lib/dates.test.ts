import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  formatDate,
  formatDateTime,
  formatMonth,
  isIsoDate,
  isTimeZoneName,
  termEnd,
  termLength,
  todayIn,
} from './dates';

describe('isIsoDate', () => {
  it.each(['2026-12-23', '2024-02-29', '2000-02-29', '2026-01-31', '2026-04-30'])(
    '%s is a day',
    (day) => {
      expect(isIsoDate(day)).toBe(true);
    },
  );

  it.each([
    '2026-02-29', // not a leap year
    '1900-02-29', // divisible by 100, not by 400
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-12-00',
    '2026-2-5',
    '2026-12-23T00:00',
    ' 2026-12-23',
    '',
  ])('%j is not', (day) => {
    expect(isIsoDate(day)).toBe(false);
  });
});

describe('formatDate', () => {
  it.each([
    ['2026-12-23', '23 Dec 2026'],
    ['2027-01-01', '1 Jan 2027'],
    ['2024-02-29', '29 Feb 2024'],
  ])('%s → %s', (day, text) => {
    expect(formatDate(day)).toBe(text);
  });

  it('throws on something that is not a day, rather than showing it', () => {
    expect(() => formatDate('2026-02-30')).toThrow('Not a YYYY-MM-DD date: 2026-02-30');
    expect(() => formatDate('2026-12-23T10:00:00Z')).toThrow('Not a YYYY-MM-DD date');
  });
});

describe('formatMonth', () => {
  it.each([
    ['2026-12', 'December 2026'],
    ['2027-01', 'January 2027'],
  ])('%s → %s', (month, text) => {
    expect(formatMonth(month)).toBe(text);
  });

  it.each(['2026-13', '2026-00', '2026-1', '2026-12-01', ''])('%j throws', (month) => {
    expect(() => formatMonth(month)).toThrow('Not a YYYY-MM month');
  });
});

describe('formatDateTime: an instant, in the Owner time zone', () => {
  it.each([
    ['2026-12-23T10:35:00.000Z', 'Asia/Kolkata', '23 Dec 2026, 4:05 pm'],
    ['2026-12-23T10:35:00.000Z', 'UTC', '23 Dec 2026, 10:35 am'],
    ['2026-12-22T18:30:00.000Z', 'Asia/Kolkata', '23 Dec 2026, 12:00 am'], // midnight
    ['2026-12-23T06:30:00.000Z', 'Asia/Kolkata', '23 Dec 2026, 12:00 pm'], // noon
    ['2026-12-23T03:00:00.000Z', 'America/New_York', '22 Dec 2026, 10:00 pm'], // the day before
    ['2026-07-01T12:00:00.000Z', 'America/New_York', '1 Jul 2026, 8:00 am'], // summer time
  ])('%s in %s → %s', (iso, timeZone, text) => {
    expect(formatDateTime(iso, timeZone)).toBe(text);
  });

  it('throws on a timestamp it cannot read', () => {
    expect(() => formatDateTime('yesterday', 'UTC')).toThrow('Not a timestamp: yesterday');
  });
});

describe('todayIn', () => {
  it("is the Owner's calendar day, not the browser's", () => {
    // 19:00 UTC on the 22nd is already 00:30 on the 23rd in India.
    const now = new Date('2026-12-22T19:00:00.000Z');
    expect(todayIn('Asia/Kolkata', now)).toBe('2026-12-23');
    expect(todayIn('UTC', now)).toBe('2026-12-22');
  });

  it('pads month and day to two digits', () => {
    expect(todayIn('UTC', new Date('2027-01-05T08:00:00.000Z'))).toBe('2027-01-05');
  });
});

describe('isTimeZoneName: the backend rule', () => {
  it.each(['Asia/Kolkata', 'UTC', 'Europe/London', 'America/New_York'])('%s is a zone', (name) => {
    expect(isTimeZoneName(name)).toBe(true);
  });

  it.each(['Mars/Olympus', '', 'Kolkata', '+05:30', '-08:00'])('%j is not', (name) => {
    expect(isTimeZoneName(name)).toBe(false);
  });
});

describe('day arithmetic', () => {
  it('adds days across months, years and a leap day', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-26', 30)).toBe('2027-01-25');
  });

  it("adds months, stopping at a shorter month's last day", () => {
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2027-01-31', 11)).toBe('2027-12-31');
    expect(addMonths('2026-03-31', 12)).toBe('2027-03-31');
  });

  it('ends a term the day before the same date', () => {
    expect(termEnd('2027-01-01', 11)).toBe('2027-11-30');
    expect(termEnd('2027-01-01', 12)).toBe('2027-12-31');
    expect(termEnd('2026-12-15', 11)).toBe('2027-11-14');
  });

  it('says how long a term is, both ends counted', () => {
    expect(termLength('2027-01-01', '2027-11-30')).toBe('11 months');
    expect(termLength('2026-12-15', '2027-01-14')).toBe('1 month');
    expect(termLength('2027-01-01', '2027-02-14')).toBe('45 days');
    expect(termLength('2027-01-01', '2027-01-01')).toBe('1 day');
    expect(termLength('2027-01-02', '2027-01-01')).toBeNull();
  });
});
