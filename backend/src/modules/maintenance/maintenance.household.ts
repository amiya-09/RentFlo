import type { Prisma } from '../../../generated/prisma/client.js';
import { LIVE_LEASE_STATUSES, TENANT_VISIBLE_LEASE_STATUSES } from '../../lib/occupancy.js';

// Who a request belongs to. It hangs on the lease that was live when it was raised, not on the
// flat, so the flat's next tenants never see what the last ones wrote. A renewal is a new lease
// for the same household, so whoever is on it sees the requests of the leases before it too.

// The leases whose requests this tenant may see: theirs, and every lease those renewed. `true`
// when they live there now (they're on the chain's live lease), so they may act and not only read.
//
// WITH RECURSIVE: a query that reads its own result. It starts from the tenant's leases, then
// adds the lease each of them renewed until none is left. UNION drops repeats, so it ends.
export async function householdLeases(
  db: Prisma.TransactionClient,
  tenantId: string,
): Promise<Map<string, boolean>> {
  const rows = await db.$queryRaw<{ id: string; lives: boolean }[]>`
    WITH RECURSIVE mine AS (
      SELECT l.id, l."previousLeaseId", l.status::text = ANY(${[...LIVE_LEASE_STATUSES]}) AS lives
      FROM "Lease" l JOIN "LeaseTenant" m ON m."leaseId" = l.id
      WHERE m."tenantId" = ${tenantId}::uuid
        AND l.status::text = ANY(${[...TENANT_VISIBLE_LEASE_STATUSES]})
      UNION
      SELECT before.id, before."previousLeaseId", mine.lives
      FROM mine JOIN "Lease" before ON before.id = mine."previousLeaseId"
    )
    SELECT id, bool_or(lives) AS lives FROM mine GROUP BY id`;
  return new Map(rows.map(({ id, lives }) => [id, lives]));
}

// The one filter every /me/maintenance read and write goes through (and group G's photos).
export function myRequestWhere(
  household: Map<string, boolean>,
): Prisma.MaintenanceRequestWhereInput {
  return { leaseId: { in: [...household.keys()] } };
}

// The logins to tell about a request: whoever is on the live lease of its chain. Nobody once the
// household has moved out.
export async function householdUserIds(
  tx: Prisma.TransactionClient,
  leaseId: string,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ userId: string }[]>`
    WITH RECURSIVE later AS (
      SELECT id, status FROM "Lease" WHERE id = ${leaseId}::uuid
      UNION
      SELECT r.id, r.status FROM "Lease" r JOIN later ON r."previousLeaseId" = later.id
    )
    SELECT t."userId" FROM later
    JOIN "LeaseTenant" m ON m."leaseId" = later.id
    JOIN "Tenant" t ON t.id = m."tenantId"
    WHERE later.status::text = ANY(${[...LIVE_LEASE_STATUSES]})
    ORDER BY t."userId"`;
  return rows.map((row) => row.userId);
}
