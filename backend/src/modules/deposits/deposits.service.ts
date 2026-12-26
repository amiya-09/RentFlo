import { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { readLeaseChain } from '../leases/leases.chain.js';
import { readUnpaid } from './deposits.reads.js';
import type { ListDepositsQuery } from './deposits.schemas.js';
import {
  depositDetailSelect,
  depositListSelect,
  toDepositDetail,
  toDepositListItem,
  type DepositDetail,
  type DepositListItem,
} from './deposits.views.js';

// The deposit reads (piece 27b). Owner-only (router guard). Deducting is deposits.deduct.ts,
// settling deposits.settle.ts.

// GET /deposits' filter, which the dashboard's count uses too (piece 50).
export function depositWhere({
  status,
}: Pick<ListDepositsQuery, 'status'>): Prisma.DepositWhereInput {
  return status === undefined ? {} : { status };
}

// GET /deposits. Oldest first (ARCHITECTURE §1 Pagination): `?status=IN_SETTLEMENT` is the
// Owner's to-do list, and the one waiting longest comes first.
export async function listDeposits(query: ListDepositsQuery): Promise<Page<DepositListItem>> {
  const rows = await prisma.deposit.findMany({
    where: { AND: [depositWhere(query), pageWhere(query.cursor)] },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    select: depositListSelect,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toDepositListItem), nextCursor: page.nextCursor };
}

// GET /deposits/:id. REPEATABLE READ, like the credit statement: the deposit, its statement,
// the lease's credit and the chain's unpaid invoices are read from one snapshot. At READ COMMITTED a
// deduction committing between two reads would leave the numbers on the screen not adding up.
export async function getDeposit(depositId: string): Promise<DepositDetail> {
  return prisma.$transaction(
    async (tx) => {
      const row = await tx.deposit.findUnique({
        where: { id: depositId },
        select: depositDetailSelect,
      });
      if (row === null) {
        throw notFound('Deposit');
      }
      const chain = await readLeaseChain(tx, row.lease.id);
      return toDepositDetail(row, await readUnpaid(tx, chain));
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
