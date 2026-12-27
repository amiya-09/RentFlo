import { addDays, firstDayOfMonth, instantAt, lastDayOfMonth } from '../../lib/dates.js';

// A stretch of the Owner's calendar, both days included.
export interface Period {
  from: Date;
  to: Date;
}

export function monthOf(day: Date): Period {
  return { from: firstDayOfMonth(day), to: lastDayOfMonth(day) };
}

export function isWithin(day: Date, { from, to }: Period): boolean {
  return day >= from && day <= to;
}

// The same stretch as moments, for a column that holds a moment rather than a day: from midnight
// on the first day to just before midnight after the last, by the Owner's clock.
export function momentsOf({ from, to }: Period, timezone: string): { gte: Date; lt: Date } {
  return { gte: instantAt(timezone, from, 0), lt: instantAt(timezone, addDays(to, 1), 0) };
}
