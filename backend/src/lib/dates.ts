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

// Whole days from `from` to `to` (both UTC midnights); negative if `to` is earlier.
export function daysFrom(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}
