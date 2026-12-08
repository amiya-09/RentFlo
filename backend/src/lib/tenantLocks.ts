import type { Prisma } from '../../generated/prisma/client.js';

// The Tenant row lock (ARCHITECTURE §1 Lock order). Every change to a tenant takes it
// first, before touching the tenant's User, AuthToken or Lease rows: invite re-send,
// invite accept, and the Owner's edits, login disable/enable and archive/unarchive.
// Whoever arrives second waits here holding nothing else, so these queue instead of
// deadlocking (piece 7 found the deadlock when accept locked a token row before the
// Tenant row).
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

// Every lease this tenant is on (any status, as primary or co-tenant), FOR SHARE, in id
// order: Tenant → Lease in the global lock order (ARCHITECTURE §1). Tenant archive takes it
// after the Tenant lock, before its guard reads invoices and deposits. Phase 3 code that can
// leave a lease owing money or holding an unsettled deposit locks that Lease FOR UPDATE
// first, so it either commits before the guard reads or waits for the archive to finish.
// FOR SHARE, not FOR UPDATE: archive only reads these rows.
export async function lockLeasesOfTenantForShare(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM "Lease"
    WHERE id IN (SELECT "leaseId" FROM "LeaseTenant" WHERE "tenantId" = ${tenantId}::uuid)
    ORDER BY id
    FOR SHARE`;
}
