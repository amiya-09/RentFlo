import type { Prisma } from '../../../generated/prisma/client.js';
import { addDays, firstDayOfMonth, lastDayOfMonth } from '../../lib/dates.js';
import { LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';

// Which months' rent should have been billed, and which leases are missing it (piece 23; moved
// here from monthlyBilling.ts in piece 50). The monthly job bills by these rules, and GET
// /leases?rentUnbilled= and the dashboard report what it missed by the same ones, so they can't
// disagree. A month is its first day, at UTC midnight (lib/dates.ts).

// "This lease has a RENT invoice for the month starting `monthStart`", in any status (a VOID
// one waived the month, D10). The same range ensureRentInvoice looks up under the lock.
function rentInvoiceIn(monthStart: Date): Prisma.InvoiceWhereInput {
  return { type: 'RENT', periodStart: { gte: monthStart, lte: lastDayOfMonth(monthStart) } };
}

// Live leases with at least one day to bill in the month starting `monthStart`.
function billableIn(monthStart: Date): Prisma.LeaseWhereInput {
  return {
    status: { in: [...LIVE_LEASE_STATUSES] },
    startDate: { lte: lastDayOfMonth(monthStart) },
    OR: [{ moveOutDate: null }, { moveOutDate: { gte: monthStart } }],
  };
}

// Live leases with a day to bill in that month and no RENT invoice for it.
export function unbilledIn(monthStart: Date): Prisma.LeaseWhereInput {
  return { ...billableIn(monthStart), invoices: { none: rentInvoiceIn(monthStart) } };
}

export function previousMonth(monthStart: Date): Date {
  return firstDayOfMonth(addDays(monthStart, -1));
}

// Whether this month's rent is due to be generated: from the Owner's generation day on.
export function generationDayHasCome(today: Date, invoiceGenerationDay: number): boolean {
  return today.getUTCDate() >= invoiceGenerationDay;
}

// The months whose rent should be billed by `today`, oldest first: last month, and this one
// once the generation day has come. Before that day a missing invoice is only early.
export function monthsDue(today: Date, invoiceGenerationDay: number): Date[] {
  const month = firstDayOfMonth(today);
  return generationDayHasCome(today, invoiceGenerationDay)
    ? [previousMonth(month), month]
    : [previousMonth(month)];
}
