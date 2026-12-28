import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { coreEnv } from '../config/coreEnv.js';
import { clearAnalyticsCache } from './analyticsCache.js';
import { createPool } from './database.js';
import { noteMayHaveSaved } from './requestContext.js';

// Prisma 7 talks to Postgres through a driver adapter (the `pg` library), here with our own pool,
// which has time limits. disposeExternalPool: $disconnect() closes it too.
const adapter = new PrismaPg(createPool(coreEnv.DATABASE_URL), { disposeExternalPool: true });

export const prisma = new PrismaClient({ adapter });

// Every transaction clears the analytics cache once it has committed (group H): $transaction's
// promise resolves after the COMMIT. In one place, because about forty services write something
// the Owner's figures count, and a forgotten call would show wrong money with no error anywhere.
// Clearing too often only costs one small Redis command.
//
// Not after REPEATABLE READ: in this app those only read (dashboard, statements, analytics), so
// they aren't noted as "may have saved" either (lib/requestContext.ts).
// Not after a failed one: it changed nothing. A single write outside a transaction isn't seen
// here; the only one that analytics counts is a new building (buildings.service.ts).
const transaction = prisma.$transaction.bind(prisma) as (
  work: unknown,
  options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
) => Promise<unknown>;

// $transaction has two forms (a function, or a list of queries), and TypeScript can't check one
// function against both, so the cast says it: this has the same type as what it replaces.
prisma.$transaction = (async (work: unknown, options?: Parameters<typeof transaction>[1]) => {
  const writes = options?.isolationLevel !== Prisma.TransactionIsolationLevel.RepeatableRead;
  const result = await transaction(writes ? noted(work) : work, options);
  if (writes) {
    await clearAnalyticsCache();
  }
  return result;
}) as typeof prisma.$transaction;

// Notes that the transaction has started, at the moment it calls `work`. Not earlier: one that
// never got a connection has certainly saved nothing, and its request may simply be sent again.
// (The list form calls nothing; its writes are noted one by one as they're sent, in database.ts.)
function noted(work: unknown): unknown {
  if (typeof work !== 'function') {
    return work;
  }
  return (tx: unknown): unknown => {
    noteMayHaveSaved();
    return work(tx) as unknown;
  };
}
