import { plural } from './text';

// Dates in the browser. The API sends calendar days as "YYYY-MM-DD" and months as "YYYY-MM"
// (ARCHITECTURE §1). They stay strings here: `new Date('2026-12-23')` is UTC midnight, which
// a browser west of Greenwich shows as 22 December. So a calendar day is never turned into a
// Date; only instants (timestamps such as `processedAt`) are, and they are shown in the
// Owner's time zone from Settings, not the browser's.

// Fixed English names rather than Intl, as the backend does (its dates.ts): the same day
// reads the same on a page and inside a server message.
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

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH = /^(\d{4})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// MONTH_NAMES[i] is `string | undefined` to the compiler (noUncheckedIndexedAccess): it
// can't know i is 0–11. Callers check the range first, so a miss is a bug and throws.
function monthName(month: number): string {
  const name = MONTH_NAMES[month - 1];
  if (name === undefined) {
    throw new Error(`No month ${month}`);
  }
  return name;
}

// "YYYY-MM-DD" → its numbers, or null unless it's a real calendar day in exactly that form:
// "2026-02-29" and "2026-2-5" are null. The same rule as the backend's z.iso.date(), so a
// form can refuse what the API would.
function parseIsoDate(value: string): { year: number; month: number; day: number } | null {
  const match = ISO_DATE.exec(value);
  if (match === null) {
    return null;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const valid = month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
  return valid ? { year, month, day } : null;
}

export function isIsoDate(value: string): boolean {
  return parseIsoDate(value) !== null;
}

// "2026-12-23" → "23 Dec 2026". A day that isn't valid is a bug in the data, so it throws
// rather than showing something that looks like a date.
export function formatDate(value: string): string {
  const parsed = parseIsoDate(value);
  if (parsed === null) {
    throw new Error(`Not a YYYY-MM-DD date: ${value}`);
  }
  return `${parsed.day} ${monthName(parsed.month).slice(0, 3)} ${parsed.year}`;
}

// ── Arithmetic on days ──
//
// A day becomes a count of milliseconds only inside these functions, at UTC midnight, where
// every day has 24 hours; no time zone is ever involved. The same rules as the backend's
// dates.ts, so a date suggested here is one the server agrees with.

const DAY_MS = 86_400_000;

function toUtc(day: string): number {
  const parsed = parseIsoDate(day);
  if (parsed === null) {
    throw new Error(`Not a YYYY-MM-DD date: ${day}`);
  }
  return Date.UTC(parsed.year, parsed.month - 1, parsed.day);
}

export function addDays(day: string, days: number): string {
  return new Date(toUtc(day) + days * DAY_MS).toISOString().slice(0, 10);
}

// The same day `months` later, or the month's last day when it's shorter: 31 Jan + 1 month
// is 28 Feb.
export function addMonths(day: string, months: number): string {
  const [year = 0, month = 0, date = 0] = day.split('-').map(Number);
  const total = year * 12 + (month - 1) + months;
  const [newYear, newMonth] = [Math.floor(total / 12), (total % 12) + 1];
  const newDay = Math.min(date, daysInMonth(newYear, newMonth));
  return `${newYear}-${String(newMonth).padStart(2, '0')}-${String(newDay).padStart(2, '0')}`;
}

// The last day of a term of `months` from `start`: 1 Jan + 11 months ends on 30 Nov.
export function termEnd(start: string, months: number): string {
  return addDays(addMonths(start, months), -1);
}

// "11 months", or "45 days" when it isn't whole months. Both ends count. null if the end is
// before the start.
export function termLength(start: string, end: string): string | null {
  if (end < start) {
    return null; // "YYYY-MM-DD" sorts as dates do
  }
  const dayAfter = addDays(end, 1);
  const months =
    (Number(dayAfter.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(dayAfter.slice(5, 7)) -
    Number(start.slice(5, 7));
  if (months > 0 && addMonths(start, months) === dayAfter) {
    return plural(months, 'month');
  }
  return plural((toUtc(dayAfter) - toUtc(start)) / DAY_MS, 'day');
}

// "2026-12" → "December 2026": a billing month (a RENT invoice's period).
export function formatMonth(month: string): string {
  const match = ISO_MONTH.exec(month);
  const number = Number(match?.[2]);
  if (match === null || number < 1 || number > 12) {
    throw new Error(`Not a YYYY-MM month: ${month}`);
  }
  return `${monthName(number)} ${match[1]}`;
}

// Every month from `first` to `last` ("YYYY-MM"), both included, oldest first. None when `last`
// is before `first` ("YYYY-MM" sorts as months do).
export function monthsFrom(first: string, last: string): string[] {
  const months: string[] = [];
  for (let day = `${first}-01`; day.slice(0, 7) <= last; day = addMonths(day, 1)) {
    months.push(day.slice(0, 7));
  }
  return months;
}

// The parts of an instant as a clock in `timeZone` shows it, as numbers. Intl does the zone
// arithmetic (including daylight saving elsewhere); only its digits are used, never its text.
function partsIn(
  timeZone: string,
  instant: Date,
): Record<'year' | 'month' | 'day' | 'hour' | 'minute', number> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23', // 0–23, so midnight is 0 rather than 24 in some engines
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type);
    if (found === undefined) {
      throw new Error(`Intl gave no ${type} for ${timeZone}`);
    }
    return Number(found.value);
  };
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
  };
}

// A timestamp from the API ("2026-12-23T10:35:00.000Z") → "23 Dec 2026, 4:05 pm" in the
// Owner's time zone.
export function formatDateTime(iso: string, timeZone: string): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`Not a timestamp: ${iso}`);
  }
  const { year, month, day, hour, minute } = partsIn(timeZone, instant);
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const suffix = hour < 12 ? 'am' : 'pm';
  return `${day} ${monthName(month).slice(0, 3)} ${year}, ${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

// The same for the tenant portal, on the reader's own clock: the Owner's time zone is a setting of
// the Owner's, and a tenant remembers when they pressed "Pay" by the clock they were looking at.
// (Calendar days, such as a due date, are strings from the API and never need a zone.)
export function formatLocalDateTime(iso: string): string {
  return formatDateTime(iso, Intl.DateTimeFormat().resolvedOptions().timeZone);
}

// "23 Dec 2026": the day of a timestamp, on the reader's own clock.
export function formatLocalDate(iso: string): string {
  return formatLocalDateTime(iso).replace(/,.*$/, '');
}

// Today in `timeZone` as "YYYY-MM-DD": the default for a "paid on" field. The Owner's zone,
// not the browser's, because the server decides "today" the same way (its todayIn).
// `now` is a parameter so tests can pass any instant.
export function todayIn(timeZone: string, now: Date = new Date()): string {
  const { year, month, day } = partsIn(timeZone, now);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// An IANA time zone name the browser knows ("Asia/Kolkata", "UTC"), as the backend's
// isTimeZoneName checks it: Intl refuses an unknown name. Offsets ("+05:30") are refused on
// purpose, as there: a zone follows daylight saving rules, a fixed offset doesn't.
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
