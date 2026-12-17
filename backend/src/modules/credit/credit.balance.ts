import type { Prisma } from '../../../generated/prisma/client.js';

// The lease's unspent credit, or null if there's no such lease. The statement's first read,
// in its own module so the race test can pause right after it (vi.mock only intercepts
// calls between modules).
export async function readCreditBalance(
  tx: Prisma.TransactionClient,
  leaseId: string,
): Promise<number | null> {
  const lease = await tx.lease.findUnique({
    where: { id: leaseId },
    select: { creditBalancePaise: true },
  });
  return lease?.creditBalancePaise ?? null;
}
