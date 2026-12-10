import type { Prisma } from '../../../generated/prisma/client.js';

// The settings row lock, FOR UPDATE until the transaction ends. Only PATCH /settings takes
// it: two PATCHes, one sending the due day and one the generation day, could each pass the
// cross-field check against the old row and together break AppSettings_days (a 500). With
// the lock the second waits, then reads the first one's values.
//
// AppSettings is a standalone singleton, outside the Building → … → Lease order (ARCHITECTURE
// §1). Readers (ownerToday, billing) don't lock it, and nothing else holds this lock while
// waiting for another one, so it can't be part of a deadlock.
//
// It returns the row it locked, so the values the PATCH checks are read under the lock, in
// the same statement. In its own module (like leases.locks.ts) so race tests can wrap it
// with vi.mock.

export interface LockedSettings {
  businessName: string;
  businessAddress: string;
  invoiceGenerationDay: number;
  invoiceDueDay: number;
  timezone: string;
  updatedAt: Date;
}

// Returns null if the row doesn't exist (an unseeded database).
export async function lockSettings(tx: Prisma.TransactionClient): Promise<LockedSettings | null> {
  const rows = await tx.$queryRaw<LockedSettings[]>`
    SELECT "businessName", "businessAddress", "invoiceGenerationDay", "invoiceDueDay",
           timezone, "updatedAt"
    FROM "AppSettings" WHERE id = 1 FOR UPDATE`;
  return rows[0] ?? null;
}
