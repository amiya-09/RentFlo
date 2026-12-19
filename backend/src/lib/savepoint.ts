import type { Prisma } from '../../generated/prisma/client.js';

// Undoes part of a transaction and keeps the rest (piece 31b). SAVEPOINT marks a place;
// ROLLBACK TO SAVEPOINT undoes everything written since, and lets go of the row locks taken
// since, while what the caller wrote before it stays in the open transaction.
//
// `work` returns null to be undone. A thrown error isn't caught: it ends the whole
// transaction, as everywhere else.
//
// Not safe inside itself: the inner call would reuse the name. It has one caller, the capture
// of an online payment.
export async function undoIfNull<T>(
  tx: Prisma.TransactionClient,
  work: () => Promise<T | null>,
): Promise<T | null> {
  await tx.$executeRaw`SAVEPOINT undo_if_null`;
  const result = await work();
  if (result === null) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT undo_if_null`;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT undo_if_null`; // forget the mark; what's kept is kept
  return result;
}
