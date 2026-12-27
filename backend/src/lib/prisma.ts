import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { coreEnv } from '../config/coreEnv.js';
import { clearAnalyticsCache } from './analyticsCache.js';

// Prisma 7 talks to Postgres through a driver adapter (the `pg` library).
const adapter = new PrismaPg({ connectionString: coreEnv.DATABASE_URL });

export const prisma = new PrismaClient({ adapter });

// Every transaction clears the analytics cache once it has committed (group H): $transaction's
// promise resolves after the COMMIT. In one place, because about forty services write something
// the Owner's figures count, and a forgotten call would show wrong money with no error anywhere.
// Clearing too often only costs one small Redis command.
//
// Not after REPEATABLE READ: in this app those only read (dashboard, statements, analytics).
// Not after a failed one: it changed nothing. A single write outside a transaction isn't seen
// here; the only one that analytics counts is a new building (buildings.service.ts).
const transaction = prisma.$transaction.bind(prisma) as (
  work: unknown,
  options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
) => Promise<unknown>;

// $transaction has two forms (a function, or a list of queries), and TypeScript can't check one
// function against both, so the cast says it: this has the same type as what it replaces.
prisma.$transaction = (async (work: unknown, options?: Parameters<typeof transaction>[1]) => {
  const result = await transaction(work, options);
  if (options?.isolationLevel !== Prisma.TransactionIsolationLevel.RepeatableRead) {
    await clearAnalyticsCache();
  }
  return result;
}) as typeof prisma.$transaction;
