import type { Prisma } from '../../generated/prisma/client.js';

// Gapless document numbers (ARCHITECTURE §2.4): INV-2026-000001, INV-2026-000002, ... with
// no number skipped, even when a transaction that took one rolls back. One Counter row per
// kind and year ("INVOICE:2026"), holding the last number handed out.
//
// Why not a Postgres SEQUENCE: nextval() is never rolled back, so a failed issue would
// leave a hole in the numbering, which an auditor reads as a missing (deleted?) invoice.
//
// Piece 25 adds 'RECEIPT' (RCPT-2026-000001) to the union and the prefix table.
export type CounterKind = 'INVOICE';

const PREFIX = { INVOICE: 'INV' } as const satisfies Record<CounterKind, string>;

// INV-2026-000123. padStart only adds zeros: past 999,999 the number simply grows a digit.
export function formatNumber(kind: CounterKind, year: number, value: number): string {
  return `${PREFIX[kind]}-${year}-${String(value).padStart(6, '0')}`;
}

// The next number of this kind for this year, inside the caller's transaction.
//
// One statement: insert the year's row with 1, or, if it exists, add 1 to it. Either way
// Postgres keeps a row lock on it until the transaction ends, so:
// - a second allocation waits here until the first transaction commits or rolls back;
// - a rollback undoes the +1 with everything else, so the waiter gets that same number;
// - two "first of the year" inserts don't fail: the second waits on the first's key and
//   then takes the DO UPDATE branch (or inserts 1, if the first rolled back).
//
// Always the LAST lock a transaction takes (ARCHITECTURE §1 Lock order). Every issue in the
// system queues on this row, so it should be held as briefly as possible, and a transaction
// holding it must never wait for another lock: after it, only the new invoice's own rows
// (under the Lease lock the caller already holds) are written. issueInvoice is its only
// caller, and it runs after the caller's locks.
export async function allocateNumber(
  tx: Prisma.TransactionClient,
  kind: CounterKind,
  year: number,
): Promise<string> {
  const key = `${kind}:${year}`;
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "Counter" (key, value) VALUES (${key}, 1)
    ON CONFLICT (key) DO UPDATE SET value = "Counter".value + 1
    RETURNING value`;
  const value = rows[0]?.value;
  if (value === undefined) {
    throw new Error(`Counter ${key} returned no value`);
  }
  return formatNumber(kind, year, value);
}
