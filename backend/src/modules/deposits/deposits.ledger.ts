import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositTransactionType,
  OutgoingPaymentMethod,
} from '../../../generated/prisma/enums.js';
import { DEPOSIT_SIGN } from './deposits.rules.js';

// The deposit ledger rows that deductions and refunds write, and the ones that undo them
// (ARCHITECTURE §2.7). Each changes the cached balance by the row's amount, in the same
// transaction. Callers pass positive amounts; the row's type decides the sign (DEPOSIT_SIGN).
//
// PRECONDITION: the caller holds the Lease FOR UPDATE and the deposit is IN_SETTLEMENT, except
// for the two transfers (renewal activation, piece 28b) and the release (a deposit change on a
// live lease, piece 28e) at the end.

// A `type`, not an `interface`, so it fits the audit row's JSON (credit.apply.ts says why).
export type DepositEntry = {
  depositId: string;
  depositTransactionId: string;
  amountPaise: number; // signed, as stored
  balancePaise: number; // the deposit's balance afterwards
};

// Omit<T, K> is T without the fields named in K: the row's other columns, which each writer
// below fills in, minus the two this function decides itself.
type RowFields = Omit<Prisma.DepositTransactionUncheckedCreateInput, 'type' | 'amountPaise'>;

async function write(
  tx: Prisma.TransactionClient,
  type: DepositTransactionType,
  magnitudePaise: number, // positive
  fields: RowFields,
): Promise<DepositEntry> {
  const amountPaise = DEPOSIT_SIGN[type] * magnitudePaise;
  const row = await tx.depositTransaction.create({
    data: { ...fields, type, amountPaise },
    select: { id: true },
  });
  // Relative, as everywhere: if a caller ever forgot the lock, Deposit_balance (>= 0) would
  // refuse a second deduction of the same money instead of one update losing the other.
  const deposit = await tx.deposit.update({
    where: { id: fields.depositId },
    data: { balancePaise: { increment: amountPaise } },
    select: { balancePaise: true },
  });
  return {
    depositId: fields.depositId,
    depositTransactionId: row.id,
    amountPaise,
    balancePaise: deposit.balancePaise,
  };
}

// The deposit pays `amountPaise` of an invoice. `paymentId` is the DEPOSIT_ADJUSTMENT payment
// the caller has made on that invoice.
export function writeDeduction(
  tx: Prisma.TransactionClient,
  entry: { depositId: string; paymentId: string; amountPaise: number; occurredOn: Date },
): Promise<DepositEntry> {
  const { amountPaise, ...fields } = entry;
  return write(tx, 'DEDUCTION', amountPaise, fields);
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
  const { amountPaise, ...fields } = entry;
  return write(tx, 'DEDUCTION_REVERSAL', amountPaise, fields);
}

// Money paid back to one of the lease's tenants (piece 27c). `occurredOn` is the day it was
// paid; `number` comes from the REFUND counter.
export function writeRefund(
  tx: Prisma.TransactionClient,
  entry: {
    depositId: string;
    amountPaise: number;
    number: string;
    requestId: string;
    payeeTenantId: string;
    refundMethod: OutgoingPaymentMethod;
    reference: string | null;
    occurredOn: Date;
  },
): Promise<DepositEntry> {
  const { amountPaise, ...fields } = entry;
  return write(tx, 'REFUND', amountPaise, fields);
}

// A refund entered wrongly, or a transfer that bounced: the money is back in the deposit.
// `reversesId` is unique, so the database refuses a second reversal of the same refund.
export function undoRefund(
  tx: Prisma.TransactionClient,
  entry: {
    depositId: string;
    reversesId: string;
    amountPaise: number;
    reason: string;
    occurredOn: Date;
  },
): Promise<DepositEntry> {
  const { amountPaise, ...fields } = entry;
  return write(tx, 'REFUND_REVERSAL', amountPaise, fields);
}

// Credit that was swept into this deposit goes back to the lease, because the payment it came
// from is being reversed (piece 27d). The other half is SETTLEMENT_RETURN, in credit.sweep.ts.
export function writeCreditReturn(
  tx: Prisma.TransactionClient,
  entry: {
    depositId: string;
    paymentId: string;
    amountPaise: number;
    reason: string;
    occurredOn: Date;
  },
): Promise<DepositEntry> {
  const { amountPaise, ...fields } = entry;
  return write(tx, 'CREDIT_RETURN', amountPaise, fields);
}

// The deposit moving to a renewal (piece 28b): TRANSFER_OUT empties the old lease's deposit,
// which is then SETTLED; TRANSFER_IN puts what the renewal needs into its new one. No link
// column: the renewal chain and the audit rows tie the two halves together.
export function writeTransfer(
  tx: Prisma.TransactionClient,
  entry: {
    depositId: string;
    type: Extract<DepositTransactionType, 'TRANSFER_OUT' | 'TRANSFER_IN'>;
    amountPaise: number;
    occurredOn: Date;
  },
): Promise<DepositEntry> {
  const { type, amountPaise, ...fields } = entry;
  return write(tx, type, amountPaise, fields);
}

// The deposit was lowered below what it holds (piece 28e): the money above the new amount
// leaves it for the lease's credit. The other half is DEPOSIT_RELEASE, in credit.transfer.ts.
// Both carry the reason the Owner gave for the change (CHECK DepositTransaction_links).
export function writeRelease(
  tx: Prisma.TransactionClient,
  entry: { depositId: string; amountPaise: number; reason: string; occurredOn: Date },
): Promise<DepositEntry> {
  const { amountPaise, ...fields } = entry;
  return write(tx, 'RELEASE', amountPaise, fields);
}
