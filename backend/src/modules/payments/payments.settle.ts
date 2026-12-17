import type { Prisma } from '../../../generated/prisma/client.js';
import type { DepositStatus, InvoiceType } from '../../../generated/prisma/enums.js';
import { AppError } from '../../lib/AppError.js';
import { computeInvoiceStatus } from '../invoices/invoices.rules.js';
import { depositStatusFor, OPEN_DEPOSIT_STATUSES } from './payments.rules.js';

// payInvoice is what every successful payment does to its invoice, whoever made it: the
// Owner's offline payment (recordPayment), lease credit (applyLeaseCredit) and, in Phase 5,
// a Razorpay capture. The caller has created the Payment row and says how much of it goes
// here. unpayInvoice is its mirror, for a reversal (reversePayment).
//
// PRECONDITION: the caller holds the Lease FOR UPDATE and read `invoice` under it
// (ARCHITECTURE §1, money rows). Only rows of that lease are written, so this is safe to
// run while holding the Counter.

export interface InvoiceToPay {
  id: string;
  leaseId: string;
  type: InvoiceType;
  totalPaise: number;
  paidPaise: number;
}

// What a collection did to the deposit, for the audit row. A `type`, not an `interface`, so
// it fits Prisma's JSON (credit.apply.ts explains why).
export type DepositCollection = {
  depositId: string;
  collectedPaise: number;
  balancePaise: number;
  status: DepositStatus;
};

export async function payInvoice(
  tx: Prisma.TransactionClient,
  invoice: InvoiceToPay,
  payment: { id: string; appliedPaise: number; occurredOn: Date },
): Promise<DepositCollection | null> {
  await tx.invoice.update({
    where: { id: invoice.id },
    data: {
      // An increment, not `set`: if a caller ever forgot the lock, Invoice_money (paid <=
      // total) would stop an overpaid invoice instead of one update losing the other.
      paidPaise: { increment: payment.appliedPaise },
      status: computeInvoiceStatus(
        invoice.totalPaise,
        invoice.paidPaise + payment.appliedPaise,
        null,
      ),
    },
  });
  return invoice.type === 'DEPOSIT' ? collectDeposit(tx, invoice.leaseId, payment) : null;
}

export type DepositReversal = {
  depositId: string;
  reversedPaise: number;
  balancePaise: number;
  status: DepositStatus;
};

// `appliedPaise` is what the payment had put on this invoice, and must be more than 0: a
// payment that was all credit never touched the invoice (which may be VOID by now).
export async function unpayInvoice(
  tx: Prisma.TransactionClient,
  invoice: InvoiceToPay,
  payment: { id: string; appliedPaise: number; occurredOn: Date; reason: string },
): Promise<DepositReversal | null> {
  // The deposit first, because it may refuse: ending the lease can have CLOSED this invoice,
  // and taking money off a CLOSED one would fail as a database error (Invoice_closed).
  const deposit =
    invoice.type === 'DEPOSIT' ? await uncollectDeposit(tx, invoice.leaseId, payment) : null;
  await tx.invoice.update({
    where: { id: invoice.id },
    data: {
      paidPaise: { decrement: payment.appliedPaise },
      status: computeInvoiceStatus(
        invoice.totalPaise,
        invoice.paidPaise - payment.appliedPaise,
        null,
      ),
    },
  });
  return deposit;
}

// The lease's deposit, while money can still be collected into it or taken back out. Once
// move-out starts settling it (piece 26), neither may change the balance being settled.
async function readOpenDeposit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  refusal: string, // ends the message: "This lease's deposit is SETTLED, so <refusal>."
) {
  // By lease, not by invoice: a lease has one Deposit, but a renewal's top-up (piece 28) is
  // a DEPOSIT invoice that may not be the one the Deposit row points at.
  const deposit = await tx.deposit.findUniqueOrThrow({
    where: { leaseId },
    select: {
      id: true,
      status: true,
      balancePaise: true,
      lease: { select: { depositPaise: true } },
    },
  });
  // Collecting: ending the lease closes its unpaid deposit invoice (piece 26b) and credit skips
  // such invoices, so only a caller that checked neither gets here. Reversing: reachable.
  if (!OPEN_DEPOSIT_STATUSES.some((open) => open === deposit.status)) {
    throw new AppError(
      409,
      `This lease's deposit is ${deposit.status}, so ${refusal}.`,
      'INVALID_STATUS',
    );
  }
  return deposit;
}

// Money paid on a DEPOSIT invoice is also in the deposit ledger (§3.4).
async function collectDeposit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { id: string; appliedPaise: number; occurredOn: Date },
): Promise<DepositCollection> {
  const deposit = await readOpenDeposit(tx, leaseId, 'no more of it can be collected');
  const balancePaise = deposit.balancePaise + payment.appliedPaise;
  const status = depositStatusFor(balancePaise, deposit.lease.depositPaise);
  await tx.depositTransaction.create({
    data: {
      depositId: deposit.id,
      type: 'COLLECTION',
      amountPaise: payment.appliedPaise,
      paymentId: payment.id,
      occurredOn: payment.occurredOn,
    },
  });
  await tx.deposit.update({
    where: { id: deposit.id },
    data: { balancePaise: { increment: payment.appliedPaise }, status },
  });
  return { depositId: deposit.id, collectedPaise: payment.appliedPaise, balancePaise, status };
}

// HELD goes back to PENDING when the balance drops below what the lease requires. Dated the
// day it's undone, like every correction: the COLLECTION row keeps the day the money came.
async function uncollectDeposit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { id: string; appliedPaise: number; occurredOn: Date; reason: string },
): Promise<DepositReversal> {
  const deposit = await readOpenDeposit(tx, leaseId, "money collected for it can't be reversed");
  const balancePaise = deposit.balancePaise - payment.appliedPaise;
  const status = depositStatusFor(balancePaise, deposit.lease.depositPaise);
  await tx.depositTransaction.create({
    data: {
      depositId: deposit.id,
      type: 'REVERSAL',
      amountPaise: -payment.appliedPaise,
      paymentId: payment.id,
      reason: payment.reason,
      occurredOn: payment.occurredOn,
    },
  });
  await tx.deposit.update({
    where: { id: deposit.id },
    data: { balancePaise: { decrement: payment.appliedPaise }, status },
  });
  return { depositId: deposit.id, reversedPaise: payment.appliedPaise, balancePaise, status };
}
