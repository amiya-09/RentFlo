import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';

// The Lease row lock (ARCHITECTURE §1: Building → Floor → Flat → Tenant → Lease, so the
// Lease comes last). FOR UPDATE until the transaction ends: every change to a lease takes
// it, then checks the status it returns. Nobody can move the lease to another status
// between that check and our write, so the check under the lock is the real one.
//
// A roster change takes it only after the Flat and the Tenants: tenant archive holds a
// Tenant and then wants that tenant's Leases, so taking the Lease first would deadlock.
// PATCH and cancel touch no tenant rows and take only this lock.

export interface LockedLease {
  status: LeaseStatus;
  flatId: string;
}

// Returns null if there's no such lease.
export async function lockLeaseForUpdate(
  tx: Prisma.TransactionClient,
  leaseId: string,
): Promise<LockedLease | null> {
  const rows = await tx.$queryRaw<LockedLease[]>`
    SELECT status, "flatId" FROM "Lease" WHERE id = ${leaseId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

// For a row that belongs to a live lease but changes nothing on it (a maintenance request): the
// lease can't end until we commit. Returns its status now, or null if there's no such lease.
export async function lockLeaseForShare(
  tx: Prisma.TransactionClient,
  leaseId: string,
): Promise<LeaseStatus | null> {
  const rows = await tx.$queryRaw<{ status: LeaseStatus }[]>`
    SELECT status FROM "Lease" WHERE id = ${leaseId}::uuid FOR SHARE`;
  return rows[0]?.status ?? null;
}

// The flat's ACTIVE or NOTICE lease (at most one, a unique index), or null. PRECONDITION: the
// caller holds the Flat, so no other lease can go live meanwhile. If the lease is ending right
// now, Postgres waits for that and checks the status again, and we get null.
export async function lockLiveLeaseOfFlatForShare(
  tx: Prisma.TransactionClient,
  flatId: string,
): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lease"
    WHERE "flatId" = ${flatId}::uuid AND status IN ('ACTIVE', 'NOTICE') FOR SHARE`;
  return rows[0]?.id ?? null;
}
