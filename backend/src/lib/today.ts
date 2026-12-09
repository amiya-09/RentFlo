import type { Prisma } from '../../generated/prisma/client.js';
import { todayIn } from './dates.js';

// "Today" for business rules (ARCHITECTURE §1 "Today"): the calendar day in the Owner's
// time zone (AppSettings.timezone), never the server's. At 01:30 IST on 10 Dec a UTC server
// still thinks it is 9 Dec; a notice for "yesterday" must be refused by India's calendar.
//
// Read it after taking the row locks (§1): a request that waited on a lock across midnight
// must use the new day.

// The column default. Used when the settings row doesn't exist yet: a fresh database
// before the seed runs, and the test database, which is emptied before every test.
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';

// Takes the transaction client, so it can run inside the transaction that took the locks.
// (The global prisma client works too: it has every method a transaction client has.)
export async function ownerToday(
  db: Prisma.TransactionClient,
  now: Date = new Date(),
): Promise<Date> {
  const settings = await db.appSettings.findUnique({
    where: { id: 1 },
    select: { timezone: true },
  });
  return todayIn(settings?.timezone ?? DEFAULT_TIMEZONE, now);
}
