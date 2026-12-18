import type { Prisma } from '../../../generated/prisma/client.js';

// The deposit ledger rows a deduction writes, and the ones that undo it (ARCHITECTURE §2.7).
// Each changes the cached balance by the row's amount, in the same transaction.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE and the deposit is IN_SETTLEMENT.

// A `type`, not an `interface`, so it fits the audit row's JSON (credit.apply.ts says why).
export type DepositEntry = {
  depositId: string;
  depositTransactionId: string;
  amountPaise: number; // signed, as stored
  balancePaise: number; // the deposit's balance afterwards
};

async function write(
  tx: Prisma.TransactionClient,
  data: Prisma.DepositTransactionUncheckedCreateInput,
): Promise<DepositEntry> {
  const row = await tx.depositTransaction.create({ data, select: { id: true } });
  // Relative, as everywhere: if a caller ever forgot the lock, Deposit_balance (>= 0) would
  // refuse a second deduction of the same money instead of one update losing the other.
  const deposit = await tx.deposit.update({
    where: { id: data.depositId },
    data: { balancePaise: { increment: data.amountPaise } },
    select: { balancePaise: true },
  });
  return {
    depositId: data.depositId,
    depositTransactionId: row.id,
    amountPaise: data.amountPaise,
    balancePaise: deposit.balancePaise,
  };
}

// The deposit pays `amountPaise` of an invoice. `paymentId` is the DEPOSIT_ADJUSTMENT payment
// the caller has made on that invoice.
export function writeDeduction(
  tx: Prisma.TransactionClient,
  entry: { depositId: string; paymentId: string; amountPaise: number; occurredOn: Date },
): Promise<DepositEntry> {
  return write(tx, { ...entry, type: 'DEDUCTION', amountPaise: -entry.amountPaise });
}

// The money goes back into the deposit, because that payment is being reversed. Dated the day
// it's undone; the DEDUCTION keeps its own day.
export function undoDeduction(
  tx: Prisma.TransactionClient,
  entry: {
    depositId: string;
    paymentId: string;
    amountPaise: number;
    reason: string;
    occurredOn: Date;
  },
): Promise<DepositEntry> {
  return write(tx, { ...entry, type: 'DEDUCTION_REVERSAL' });
}
