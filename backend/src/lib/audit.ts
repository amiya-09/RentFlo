import type { Prisma } from '../../generated/prisma/client.js';

// One audit row (SPEC rule 8). Omit<T, Keys> is the opposite of Pick: every field of T
// except the listed ones. The database fills in id and createdAt, so callers can't.
export type AuditEntry = Omit<Prisma.AuditLogUncheckedCreateInput, 'id' | 'createdAt'>;

// Takes the transaction client, not the global prisma: rule 8 wants the row written in the
// same transaction as the change it records, and this signature makes that the only way to
// call it. Prisma.TransactionClient is a type inside Prisma's `Prisma` namespace (a named
// group of types), the client type that $transaction passes to its callback.
export async function recordAudit(tx: Prisma.TransactionClient, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({ data: entry });
}

// Several rows in one INSERT (createMany), e.g. one per entity a cascade archived.
export async function recordAudits(
  tx: Prisma.TransactionClient,
  entries: AuditEntry[],
): Promise<void> {
  await tx.auditLog.createMany({ data: entries });
}
