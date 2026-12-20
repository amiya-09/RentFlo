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

// The balance just after each row of a page, in the page's order: newest first. The Owner's
// statement and the tenant's (piece 37) both use it. PRECONDITION: `balancePaise` and `rows` were
// read in this transaction, at REPEATABLE READ.
export async function readBalancesAfter(
  tx: Prisma.TransactionClient,
  leaseId: string,
  balancePaise: number, // the lease's balance now
  rows: readonly { id: string; amountPaise: number }[],
): Promise<number[]> {
  // After the page's newest row = today's balance − every row newer than it (none on the first
  // page). Then each older row is one subtraction further back.
  const newest = rows[0];
  if (newest === undefined) {
    return [];
  }
  const newer = await tx.creditTransaction.aggregate({
    where: { leaseId, id: { gt: newest.id } },
    _sum: { amountPaise: true },
  });
  let balance = balancePaise - (newer._sum.amountPaise ?? 0);
  return rows.map((row) => {
    const after = balance;
    balance -= row.amountPaise;
    return after;
  });
}
