import type { Prisma } from '../../../generated/prisma/client.js';
import { myLeaseWhere } from './myLeases.service.js';

// In its own module so a race test can pause a request right after this read (vi.mock only
// intercepts calls between modules).

export interface MyLeaseRead {
  id: string;
  startDate: Date;
  creditBalancePaise: number;
}

// Every lease this tenant may see, by id (piece 37). The first read of the portal's deposit and
// credit: a lease that isn't here is a 404, and a row that points at another lease gets a link
// only if that one is here too. So one list is the whole access rule. It's short: a person's
// leases, as in GET /me/leases.
export async function readMyLeases(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<Map<string, MyLeaseRead>> {
  const rows = await tx.lease.findMany({
    where: myLeaseWhere(tenantId),
    select: { id: true, startDate: true, creditBalancePaise: true },
  });
  return new Map(rows.map((row) => [row.id, row]));
}
