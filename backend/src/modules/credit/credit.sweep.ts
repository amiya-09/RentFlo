import type { Prisma } from '../../../generated/prisma/client.js';

// Moving a lease's leftover credit into its deposit once the lease has ended, so both are
// settled as one balance (SPEC rule 10, ARCHITECTURE §2.7): by endLease, and by
// applyLeaseCredit for credit that appears afterwards. Two ledger rows of the same
// amount, one per ledger: out of the credit, into the deposit. No money moves.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE and the deposit is IN_SETTLEMENT.

// A `type`, not an `interface`, so it fits the audit row's JSON (credit.apply.ts says why).
export type CreditSweep = {
  amountPaise: number;
  creditTransactionId: string; // SETTLEMENT_TRANSFER, negative
  depositTransactionId: string; // CREDIT_TRANSFER, positive
};

// Returns null when there's no credit to move.
export async function sweepCredit(
  tx: Prisma.TransactionClient,
  { leaseId, depositId, today }: { leaseId: string; depositId: string; today: Date },
): Promise<CreditSweep | null> {
  // Through `tx`: credit created a moment ago in this transaction is visible only here.
  const { creditBalancePaise: amountPaise } = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { creditBalancePaise: true },
  });
  if (amountPaise === 0) {
    return null;
  }
  const out = await tx.creditTransaction.create({
    data: {
      leaseId,
      type: 'SETTLEMENT_TRANSFER',
      amountPaise: -amountPaise,
      occurredOn: today,
    },
    select: { id: true },
  });
  // Relative changes, as everywhere: without the lock, the CHECKs (both balances >= 0) would
  // refuse a second sweep of the same credit.
  await tx.lease.update({
    where: { id: leaseId },
    data: { creditBalancePaise: { decrement: amountPaise } },
  });
  const into = await tx.depositTransaction.create({
    data: { depositId, type: 'CREDIT_TRANSFER', amountPaise, occurredOn: today },
    select: { id: true },
  });
  await tx.deposit.update({
    where: { id: depositId },
    data: { balancePaise: { increment: amountPaise } },
  });
  return { amountPaise, creditTransactionId: out.id, depositTransactionId: into.id };
}
