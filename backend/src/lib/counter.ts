import type { Prisma } from '../../generated/prisma/client.js';

// Gapless document numbers (ARCHITECTURE §2.4): INV-2026-000001, INV-2026-000002, ... with
// no number skipped, even when a transaction that took one rolls back. One Counter row per
// kind and year ("INVOICE:2026"), holding the last number handed out.
//
// Why not a Postgres SEQUENCE: nextval() is never rolled back, so a failed issue would
// leave a hole in the numbering, which an auditor reads as a missing (deleted?) invoice.
//
// Each kind counts on its own row, so credit notes and invoices don't queue behind each
// other. RECEIPT numbers money received (piece 25), REFUND money paid back to the tenants
// (piece 27c: one series for deposit and credit refunds; a cash refund has no UTR, so this is
// its only reference). Other credit and deposit entries get none.
export type CounterKind = 'INVOICE' | 'CREDIT_NOTE' | 'RECEIPT' | 'REFUND';

const PREFIX = {
  INVOICE: 'INV',
  CREDIT_NOTE: 'CN',
  RECEIPT: 'RCPT',
  REFUND: 'RFD',
} as const satisfies Record<CounterKind, string>;

// A template literal type: the string pattern "<a CounterKind>:<a number>". 'INVOICE:2026'
// fits it; 'CREDITNOTE:2026' or a key with no year doesn't compile. A mistyped key would
// otherwise start a second series from 1 without any error.
type CounterKey = `${CounterKind}:${number}`;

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
// holding it must never wait for any other lock but a later Counter row: after it, only rows
// of the lease the caller already holds FOR UPDATE are written (the new invoice, credit note
// or payment, and the credit applied to that lease's invoices). Its callers are issueInvoice,
// writeCreditNote, recordPayment, applyCapturedPayment and the two refunds (refundFromDeposit,
// refundCredit).
//
// Two kinds in one transaction are taken in key order (CREDIT_NOTE, INVOICE, RECEIPT, REFUND),
// so two transactions can't each hold what the other wants. endLease is the one that takes
// two: all its credit notes, then its invoices (race R-2ctr). A refund takes only REFUND.
export async function allocateNumber(
  tx: Prisma.TransactionClient,
  kind: CounterKind,
  year: number,
): Promise<string> {
  const key: CounterKey = `${kind}:${year}`;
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
