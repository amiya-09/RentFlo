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

// Whoever changes a password, a login email or a reset link: the Tenant row, then the User row.
// The Owner has no Tenant row, so for them the User row alone does the queueing.
//
// FOR NO KEY UPDATE: two of these wait for each other, but a payment that is writing an email row
// for this person (whose foreign key takes KEY SHARE on the User) doesn't wait for either.
export async function lockAccount(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await lockTenantByUserId(tx, userId);
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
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

// The tenants of a lease roster, FOR SHARE, in id order (ARCHITECTURE §1, rule 2): a lease
// creation or roster change takes these after its Flat lock and refuses an archived one.
// Tenant archive takes the Tenant FOR UPDATE, so the two queue: an archive waits for the
// new roster to commit (then its guard sees the lease), or the roster change waits for the
// archive (then it sees archivedAt). A foreign key alone isn't enough: inserting a
// LeaseTenant takes only KEY SHARE on the Tenant, which doesn't block that UPDATE.
//
// `FOR SHARE OF t` locks the Tenant rows only, not the joined User rows (the name is just
// for messages). Ids not found are simply missing from the result.
export interface RosterTenant {
  id: string;
  name: string;
  archivedAt: Date | null;
}

export async function lockTenantsForShare(
  tx: Prisma.TransactionClient,
  tenantIds: string[],
): Promise<RosterTenant[]> {
  return tx.$queryRaw<RosterTenant[]>`
    SELECT t.id, u.name, t."archivedAt"
    FROM "Tenant" t JOIN "User" u ON u.id = t."userId"
    WHERE t.id = ANY(${tenantIds}::uuid[])
    ORDER BY t.id
    FOR SHARE OF t`;
}
