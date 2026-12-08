import type { Prisma } from '../../generated/prisma/client.js';

// The Tenant row lock (ARCHITECTURE §1 Lock order). Every change to a tenant takes it
// first, before touching the tenant's User or AuthToken rows: invite re-send, invite
// accept, and the Owner's edits and login disable/enable. Whoever arrives second waits
// here holding nothing else, so these queue instead of deadlocking (piece 7 found the
// deadlock when accept locked a token row before the Tenant row).
//
// FOR UPDATE until the transaction ends. Returns the ids, or null if there's no such tenant.

export interface LockedTenant {
  id: string;
  userId: string;
}

export async function lockTenantById(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<LockedTenant | null> {
  const rows = await tx.$queryRaw<LockedTenant[]>`
    SELECT id, "userId" FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

// Accepting an invite knows the user (from the token), not the tenant.
export async function lockTenantByUserId(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<LockedTenant | null> {
  const rows = await tx.$queryRaw<LockedTenant[]>`
    SELECT id, "userId" FROM "Tenant" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}
