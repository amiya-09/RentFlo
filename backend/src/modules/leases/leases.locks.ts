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
