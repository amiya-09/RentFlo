import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import { lockLeaseForUpdate, type LockedLease } from './leases.locks.js';

// Locking more than one lease (piece 28, ARCHITECTURE §1 "Two or more leases"). A renewal and
// the lease it renews are a chain; anything that writes to both locks them **oldest first**:
// renewal activation (piece 28b); the deductions, refunds and settling of a renewed lease's
// deposit, and the reversal of a deduction on an older lease's invoice (piece 28c).
//
// Tenant archive locks every lease a tenant is on FOR SHARE in id order (tenantLocks.ts). A
// renewal is always created after the lease it renews, and ids are UUIDv7 (time-ordered), so
// "oldest in the chain first" and "lowest id first" are the same order. Two transactions that
// both lock in that one order queue instead of deadlocking (race R-chainarch).
//
// One lockLeaseForUpdate per lease rather than one `ORDER BY id FOR UPDATE` statement: the
// order is then visible in the code, and the race test can pause between the two locks.

// A lease of a chain, as the settlement shows it.
export interface ChainLease {
  id: string;
  startDate: Date;
}

// The lease and every lease before it, oldest first, ending with `leaseId` (piece 28c). One
// query per hop, and a chain is usually one or two leases long. Unlocked: a lease's
// previousLeaseId is set when the renewal is created and never changes, so callers read the
// chain first and then lock it. Every lease before a live or ended one was ENDED by its
// renewal's activation (that's the only way a renewal goes live), so its deposit moved on.
export async function readLeaseChain(
  db: Prisma.TransactionClient,
  leaseId: string,
): Promise<ChainLease[]> {
  const chain: ChainLease[] = [];
  let id: string | null = leaseId;
  while (id !== null) {
    // Typed by hand: `id` is assigned from `lease` below and `lease` is read with `id`, so
    // inferring either type needs the other first. TypeScript refuses that loop (TS7022,
    // "implicitly has type 'any' because it … is referenced directly or indirectly in its own
    // initializer") rather than guess.
    const lease: { id: string; startDate: Date; previousLeaseId: string | null } | null =
      await db.lease.findUnique({
        where: { id },
        select: { id: true, startDate: true, previousLeaseId: true },
      });
    if (lease === null) {
      throw notFound('Lease');
    }
    chain.unshift({ id: lease.id, startDate: lease.startDate });
    id = lease.previousLeaseId;
  }
  return chain;
}

// The start of the renewal that took over this lease, or null if none did. At most one renewal
// of a lease isn't CANCELLED (a partial unique index), and this one is only asked about leases
// whose deposit or credit moved, so that renewal was activated.
export async function renewalStartOf(
  db: Prisma.TransactionClient,
  leaseId: string,
): Promise<Date | null> {
  const renewal = await db.lease.findFirst({
    where: { previousLeaseId: leaseId, status: { not: 'CANCELLED' } },
    select: { startDate: true },
  });
  return renewal?.startDate ?? null;
}

// Throws if a lease is missing. `chain` is oldest first: each one renews the one before it.
export async function lockLeaseChain(
  tx: Prisma.TransactionClient,
  chain: readonly string[],
): Promise<LockedLease[]> {
  // The ids are what the global order is about, so the chain order must agree with them. It
  // always does (see above); if it ever didn't, locking in chain order could deadlock with an
  // archive, so this refuses rather than lock in an order nobody else uses.
  for (let i = 1; i < chain.length; i += 1) {
    if (chain[i - 1]! >= chain[i]!) {
      throw new Error(`Lease chain is not in id order at ${chain[i]}`);
    }
  }
  const locked: LockedLease[] = [];
  for (const leaseId of chain) {
    const lease = await lockLeaseForUpdate(tx, leaseId);
    if (lease === null) {
      throw notFound('Lease');
    }
    locked.push(lease);
  }
  return locked;
}

// A renewal and the lease it renews, both FOR UPDATE, the older one first.
//
// `[previous: LockedLease, renewal: LockedLease]` is a labelled tuple: an array type with a
// fixed length and a type per position. The labels only document which is which (they don't
// exist at runtime), and destructuring gets two LockedLease values, not `LockedLease |
// undefined` as indexing a plain array would under noUncheckedIndexedAccess.
export async function lockRenewalPair(
  tx: Prisma.TransactionClient,
  previousLeaseId: string,
  renewalId: string,
): Promise<[previous: LockedLease, renewal: LockedLease]> {
  const [previous, renewal] = await lockLeaseChain(tx, [previousLeaseId, renewalId]);
  if (previous === undefined || renewal === undefined) {
    throw new Error('lockLeaseChain returned fewer leases than it was given');
  }
  return [previous, renewal];
}
