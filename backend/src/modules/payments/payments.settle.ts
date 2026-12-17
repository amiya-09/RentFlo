import type { Prisma } from '../../../generated/prisma/client.js';
import type { DepositStatus, InvoiceType } from '../../../generated/prisma/enums.js';
import { AppError } from '../../lib/AppError.js';
import { computeInvoiceStatus } from '../invoices/invoices.rules.js';
import { depositStatusFor } from './payments.rules.js';

// What every successful payment does to its invoice, whoever made it: the Owner's offline
// payment (recordPayment), lease credit (applyLeaseCredit) and, in Phase 5, a Razorpay
// capture. The caller has created the Payment row and says how much of it goes here.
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

// Money paid on a DEPOSIT invoice is also in the deposit ledger (§3.4).
async function collectDeposit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  payment: { id: string; appliedPaise: number; occurredOn: Date },
): Promise<DepositCollection> {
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
  // Not reachable until move-out exists (piece 26), which decides what an unpaid DEPOSIT
  // invoice means once the deposit is being settled.
  if (deposit.status !== 'PENDING' && deposit.status !== 'HELD') {
    throw new AppError(
      409,
      `This lease's deposit is ${deposit.status}, so no more of it can be collected.`,
      'INVALID_STATUS',
    );
  }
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
