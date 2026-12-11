import type { Prisma } from '../../generated/prisma/client.js';

// The three settings billing reads (ARCHITECTURE §5 Settings): which day the monthly rent
// invoices are generated, which day they're due, and the Owner's time zone, which decides
// what "today" is. Issuing an invoice needs all three: the issue date is the Owner's today,
// and an off-cycle invoice is due (dueDay − generationDay) days after it.
export interface BillingSettings {
  invoiceGenerationDay: number;
  invoiceDueDay: number;
  timezone: string;
}

// The column defaults (schema.prisma, AppSettings). Used when the settings row doesn't exist
// yet: a fresh database before the seed runs, and the test database, which is emptied
// before every test. A test checks these equal what Postgres fills in, so the two can't
// drift apart.
export const DEFAULT_BILLING_SETTINGS = {
  invoiceGenerationDay: 1,
  invoiceDueDay: 5,
  timezone: 'Asia/Kolkata',
} as const satisfies BillingSettings;

// A plain read, no lock: only PATCH /settings locks the row, and it never waits for another
// lock while holding it (ARCHITECTURE §1, "Outside the order"). Callers inside a transaction
// pass `tx`, after taking their own row locks, so a request that waited across midnight
// still uses the new day.
export async function readBillingSettings(db: Prisma.TransactionClient): Promise<BillingSettings> {
  const settings = await db.appSettings.findUnique({
    where: { id: 1 },
    select: { invoiceGenerationDay: true, invoiceDueDay: true, timezone: true },
  });
  return settings ?? DEFAULT_BILLING_SETTINGS;
}
