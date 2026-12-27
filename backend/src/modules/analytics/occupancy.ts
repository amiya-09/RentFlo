import type { Prisma } from '../../../generated/prisma/client.js';
import { addDays, daysFrom, todayIn } from '../../lib/dates.js';
import type { Period } from './period.js';

// Occupancy = days let ÷ days available (group H). Days rather than "how many flats are let
// today", so a flat that stood empty for half the month counts as half.

export interface LetDays {
  from: Date;
  to: Date | null; // null: still going
}

export interface FlatHistory {
  firstDay: Date; // when the flat came into the app
  lastDay: Date | null; // when it was archived
  leases: LetDays[];
}

export interface FlatDays {
  daysLet: number;
  daysAvailable: number;
}

const later = (a: Date, b: Date): Date => (a > b ? a : b);
const earlier = (a: Date, b: Date): Date => (a < b ? a : b);

// Days in [from, to], both included; 0 when `to` comes first.
function daysIn(from: Date, to: Date): number {
  return Math.max(0, daysFrom(from, to) + 1);
}

// One flat, over a period, up to today: nobody knows yet whether a day to come will be let.
//
// - Available from the day it was entered to the day it was archived. But a day it was let
//   counts as available whatever those say: leases are often entered with a start before the
//   flat's own row was made.
// - Let on every day of a lease, the last day included, whether or not the rent was paid.
//   A renewal follows its lease the next day, and no day counts twice.
export function flatDays(
  { firstDay, lastDay, leases }: FlatHistory,
  period: Period,
  today: Date,
): FlatDays {
  const end = earlier(period.to, today);
  const available = {
    from: later(firstDay, period.from),
    to: lastDay === null ? end : earlier(lastDay, end),
  };
  let daysLet = 0;
  let letWhileUnavailable = 0;
  let counted: Date | null = null; // the last day already counted
  const inOrder = [...leases].sort((a, b) => a.from.getTime() - b.from.getTime());
  for (const lease of inOrder) {
    const from = later(
      later(lease.from, period.from),
      counted === null ? period.from : addDays(counted, 1),
    );
    const to = lease.to === null ? end : earlier(lease.to, end);
    const days = daysIn(from, to);
    if (days === 0) {
      continue;
    }
    daysLet += days;
    letWhileUnavailable += days - daysIn(later(from, available.from), earlier(to, available.to));
    counted = to;
  }
  return { daysLet, daysAvailable: daysIn(available.from, available.to) + letWhileUnavailable };
}

// "86.4", or null when there was nothing to let: 0% would say every flat stood empty.
export function percentLet({ daysLet, daysAvailable }: FlatDays): number | null {
  return daysAvailable === 0 ? null : Math.round((daysLet / daysAvailable) * 1000) / 10;
}

export function sumDays(flats: readonly FlatDays[]): FlatDays {
  return {
    daysLet: flats.reduce((sum, flat) => sum + flat.daysLet, 0),
    daysAvailable: flats.reduce((sum, flat) => sum + flat.daysAvailable, 0),
  };
}

export interface FlatOccupancy extends FlatDays {
  building: { id: string; name: string };
  flat: { id: string; number: string };
}

// Every flat that was available for at least one day of the period, building by building.
export async function readOccupancy(
  db: Prisma.TransactionClient,
  period: Period,
  { today, timezone }: { today: Date; timezone: string },
): Promise<FlatOccupancy[]> {
  const flats = await db.flat.findMany({
    orderBy: [{ floor: { building: { id: 'asc' } } }, { floor: { number: 'asc' } }, { id: 'asc' }],
    select: {
      id: true,
      number: true,
      createdAt: true,
      archivedAt: true,
      floor: { select: { building: { select: { id: true, name: true } } } },
      leases: {
        // Not a draft, and not a cancelled one: nobody ever lived there under those.
        where: { status: { in: ['ACTIVE', 'NOTICE', 'ENDED'] }, startDate: { lte: period.to } },
        select: { startDate: true, moveOutDate: true },
      },
    },
  });
  return flats
    .map(({ id, number, createdAt, archivedAt, floor, leases }) => ({
      building: floor.building,
      flat: { id, number },
      ...flatDays(
        {
          firstDay: todayIn(timezone, createdAt),
          lastDay: archivedAt === null ? null : todayIn(timezone, archivedAt),
          leases: leases.map(({ startDate, moveOutDate }) => ({
            from: startDate,
            to: moveOutDate,
          })),
        },
        period,
        today,
      ),
    }))
    .filter(({ daysAvailable }) => daysAvailable > 0);
}
