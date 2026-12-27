import { z } from 'zod';

// Calendar dates (ARCHITECTURE §1 "Calendar dates"): a lease starts on a *day*, not at an
// instant. The API sends and receives them as "YYYY-MM-DD"; Postgres stores them as DATE.
//
// In JS they are Dates at **UTC midnight** of that day, because Prisma writes a DATE from
// the Date's UTC year, month and day. Never build one from local time: in IST, local
// midnight of 5 Jan is 18:30 UTC on 4 Jan, which Postgres would store as 4 Jan. (The test
// suite runs in IST so that mistake fails the tests.)

// z.iso.date() accepts only real calendar days in the exact form YYYY-MM-DD, so
// "2026-02-30", "2026-2-5" and "2026-01-05T10:00" are 400s. The range keeps typos such as
// 0226 or 2206 out; plain string comparison works because the format is fixed-width.
export const dateOnlySchema = z.iso
  .date()
  .refine(
    (day) => day >= '2000-01-01' && day <= '2099-12-31',
    'Date must be between 2000-01-01 and 2099-12-31',
  )
  .transform(fromDateOnly);

// "YYYY-MM-DD" (already checked) to a Date at UTC midnight of that day: the one place a
// calendar date is built, never from local time.
export function fromDateOnly(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

// Back to "YYYY-MM-DD" for the API: the UTC date part of the stored UTC midnight.
export function toDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const DAY_MS = 86_400_000;

// `day` plus `days` calendar days (negative goes back). Plain milliseconds on the UTC
// midnight: UTC has no daylight saving, so every day is exactly 24 hours long.
export function addDays(day: Date, days: number): Date {
  return new Date(day.getTime() + days * DAY_MS);
}

// The calendar day it is in `timeZone` at the instant `now`, as a Date at UTC midnight of
// that day (so it compares directly with stored DATE values). Intl converts the instant to
// the zone; nothing reads the machine's own time zone, so the answer is the same on a UTC
// server and in the IST test suite. `now` is a parameter so unit tests can pass any instant.
export function todayIn(timeZone: string, now: Date): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  // formatToParts gives typed pieces ({ type: 'year', value: '2026' }, a literal, ...).
  // `find` returns `… | undefined` (no such piece), so each one is checked before use.
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const found = parts.find((p) => p.type === type);
    if (found === undefined) {
      throw new Error(`Intl gave no ${type} for ${timeZone}`);
    }
    return found.value;
  };
  return fromDateOnly(`${part('year')}-${part('month')}-${part('day')}`);
}

// How far ahead of UTC a zone's clocks are at an instant, in milliseconds (India: 5½ hours).
function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const wallClock = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  );
  return wallClock - Math.trunc(at.getTime() / 1000) * 1000;
}

// The instant it is `hour` o'clock on `day` in `timeZone`: 9 on 5 December in India is 03:30 UTC.
// The offset is looked up twice, because the first guess may lie on the other side of a change to
// or from daylight saving.
export function instantAt(timeZone: string, day: Date, hour: number): Date {
  const wallClock = day.getTime() + hour * 3_600_000;
  const guess = wallClock - zoneOffsetMs(timeZone, new Date(wallClock));
  return new Date(wallClock - zoneOffsetMs(timeZone, new Date(guess)));
}

// Whether `name` is a time zone todayIn can use: Intl accepts it (an unknown name makes the
// DateTimeFormat constructor throw a RangeError, which would be a 500 wherever "today" is
// read). Intl.supportedValuesOf('timeZone') isn't used: it lists canonical names only, and
// leaves out Asia/Kolkata (the column default) and UTC. Offsets such as +05:30 are refused
// although Intl accepts them: a fixed offset is not a place and ignores daylight saving.
export function isTimeZoneName(name: string): boolean {
  if (name.startsWith('+') || name.startsWith('-')) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

// Whole days from `from` to `to` (both UTC midnights); negative if `to` is earlier.
export function daysFrom(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

// `day` plus `months` calendar months, on the same day of the month, or on the month's last
// day when that month is shorter (31 Jan + 1 month = 28 Feb, or 29 Feb in a leap year).
// Built with Date.UTC from the UTC parts, so the machine's time zone never enters.
export function addMonths(day: Date, months: number): Date {
  const total = day.getUTCFullYear() * 12 + day.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12; // 0–11
  const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate(); // day 0 = last of the previous month
  return new Date(Date.UTC(year, month, Math.min(day.getUTCDate(), lastDayOfMonth)));
}

// The end date of a renewal starting on `newStart` with the same term as `source`. A term
// of whole months (1 Jan–30 Nov is 11 months) stays whole months (1 Dec–31 Oct), because
// months differ in length and a plain day count would end a day early or late. Any other
// term keeps its number of days.
export function renewalEnd(source: { startDate: Date; endDate: Date }, newStart: Date): Date {
  const dayAfterEnd = addDays(source.endDate, 1);
  const months =
    (dayAfterEnd.getUTCFullYear() - source.startDate.getUTCFullYear()) * 12 +
    dayAfterEnd.getUTCMonth() -
    source.startDate.getUTCMonth();
  if (months > 0 && addMonths(source.startDate, months).getTime() === dayAfterEnd.getTime()) {
    return addDays(addMonths(newStart, months), -1);
  }
  return addDays(newStart, daysFrom(source.startDate, source.endDate));
}

// ── Months (piece 21: rent is billed per calendar month) ──
//
// A month is passed around as its first day: a Date at UTC midnight of the 1st, like every
// other calendar date here.

// "YYYY-MM" (the API's month format, e.g. POST /invoices/generate) to the month's 1st.
// Month 01–12 only, so "2026-13", "2026-1" and "2026-12-01" are 400s; the year range is the
// same as dateOnlySchema's.
export const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month in the form YYYY-MM, e.g. 2026-12')
  .refine(
    (month) => month >= '2000-01' && month <= '2099-12',
    'Month must be between 2000-01 and 2099-12',
  )
  .transform((month) => fromDateOnly(`${month}-01`));

// The 1st of the month `day` falls in.
export function firstDayOfMonth(day: Date): Date {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));
}

// The last day of the month `day` falls in (day 0 of the next month).
export function lastDayOfMonth(day: Date): Date {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0));
}

// 28–31, from the calendar itself, so February in a leap year is 29.
export function daysInMonth(day: Date): number {
  return lastDayOfMonth(day).getUTCDate();
}

// Fixed English names rather than Intl: invoice line text must not change with the ICU
// version Node ships (piece 19 saw ICU rename Asia/Kolkata).
export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

// With noUncheckedIndexedAccess (tsconfig), MONTH_NAMES[i] is `string | undefined`: the
// compiler can't know i is 0–11. getUTCMonth() always is, so a miss is a bug, and it throws
// rather than printing "undefined" on an invoice.
function monthName(day: Date): string {
  const name = MONTH_NAMES[day.getUTCMonth()];
  if (name === undefined) {
    throw new Error(`No month name for ${day.toISOString()}`);
  }
  return name;
}

// "December 2026"
export function monthLabel(day: Date): string {
  return `${monthName(day)} ${day.getUTCFullYear()}`;
}

// "12 Dec": a day within a month, for invoice line text.
export function shortDayLabel(day: Date): string {
  return `${day.getUTCDate()} ${monthName(day).slice(0, 3)}`;
}

// "12 December 2026": a day on its own, for a document (a receipt).
export function dayLabel(day: Date): string {
  return `${day.getUTCDate()} ${monthLabel(day)}`;
}

// "2026-12": back to the API's month format.
export function toMonthString(day: Date): string {
  return toDateOnly(day).slice(0, 7);
}

// "14 January 2027, 10:30": a moment as the clock on the wall shows it in that time zone.
export function momentLabel(at: Date, timeZone: string): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
  return `${dayLabel(todayIn(timeZone, at))}, ${time}`;
}
