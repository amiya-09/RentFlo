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
