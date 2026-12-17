import type { Prisma } from '../../../generated/prisma/client.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { OPEN_DEPOSIT_STATUSES } from '../payments/payments.rules.js';
import { payInvoice } from '../payments/payments.settle.js';
import { sweepCredit, type CreditSweep } from './credit.sweep.js';

// Lease credit paying the lease's invoices (ARCHITECTURE §2.7, SPEC rule 10). Runs in the
// same transaction whenever credit is created (a credit note, an overpayment)
// or an invoice is issued, so credit is never left beside an invoice it could pay. The one
// exception: reversing a CREDIT payment leaves its credit waiting (payments.reverse.ts).
// On an ended lease whose deposit is being settled, what's left then goes into the deposit.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE (ARCHITECTURE §1, money rows). Every
// writer of this lease's invoices, payments and credit rows takes that lock first, so the
// plain reads here are exact and the writes never wait. That matters: callers run this
// while holding the Counter, which every issue in the system queues on.

// A `type`, not an `interface`, because it's stored in the audit row's JSON. Prisma's JSON
// type accepts objects with "any string key", and TypeScript gives that to a type alias
// but not to an interface (which another file could reopen and add fields to).
export type CreditApplication = {
  invoiceId: string;
  number: string;
  paymentId: string; // the CREDIT payment; with it, the APPLIED ledger row can be found
  amountPaise: number;
};

export interface AppliedCredit {
  applied: CreditApplication[];
  balancePaise: number; // credit still on the lease afterwards
  sweptPaise: number; // moved into the deposit being settled; 0 on any other lease
}

// What applyLeaseCredit returns: the part the API shows, plus the sweep's ledger ids for the
// caller's audit row. Callers take `sweep` out before returning the rest: TypeScript accepts
// an object with extra fields here, so the ids would otherwise reach the response.
export interface CreditOutcome extends AppliedCredit {
  sweep: CreditSweep | null;
}

export interface ApplyCreditOptions {
  today: Date; // the Owner's today, for the ledger rows
  first?: string; // this invoice before any other: the one a credit note was written for
}

export async function applyLeaseCredit(
  tx: Prisma.TransactionClient,
  leaseId: string,
  { today, first }: ApplyCreditOptions,
): Promise<CreditOutcome> {
  // Through `tx`: a credit note's own credit isn't committed yet, so only tx can see it.
  const lease = await tx.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { creditBalancePaise: true, deposit: { select: { id: true, status: true } } },
  });
  let balancePaise = lease.creditBalancePaise;
  if (balancePaise === 0) {
    return { applied: [], balancePaise, sweptPaise: 0, sweep: null };
  }

  // Oldest unpaid first (by due date; ids are in creation order), whatever its type. A DEPOSIT
  // invoice too: payInvoice records the money as collected (piece 25).
  // But not once the deposit is being settled (piece 26b): skipped, not refused. payInvoice
  // would throw, and an unrelated credit note or charge on this lease would fail with it.
  // Ending a lease closes its unpaid deposit invoice, so none should be found here; this
  // keeps one bad row from blocking every other document on the lease.
  const unpaid = await tx.invoice.findMany({
    where: {
      leaseId,
      status: { in: [...UNPAID_INVOICE_STATUSES] },
      NOT: {
        type: 'DEPOSIT',
        lease: { deposit: { is: { status: { notIn: [...OPEN_DEPOSIT_STATUSES] } } } },
      },
    },
    select: {
      id: true,
      leaseId: true,
      number: true,
      type: true,
      totalPaise: true,
      paidPaise: true,
      // Razorpay orders in progress: their money is promised to the invoice, so credit
      // mustn't take its place (§2.7 "Reservation").
      payments: { where: { status: 'PENDING' }, select: { amountPaise: true } },
    },
    orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
  });
  const ordered = [
    ...unpaid.filter((invoice) => invoice.id === first),
    ...unpaid.filter((invoice) => invoice.id !== first),
  ];

  const applied: CreditApplication[] = [];
  for (const invoice of ordered) {
    const reserved = invoice.payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
    const available = invoice.totalPaise - invoice.paidPaise - reserved;
    const amountPaise = Math.min(balancePaise, available);
    if (amountPaise <= 0) {
      continue; // the credit is used up, or this invoice is fully reserved
    }
    // An internal payment, so paidPaise = Σ appliedPaise stays the one rule (§2.4). No
    // receipt number: no money arrived.
    const payment = await tx.payment.create({
      data: {
        invoiceId: invoice.id,
        method: 'CREDIT',
        status: 'SUCCEEDED',
        amountPaise,
        appliedPaise: amountPaise,
        paidOn: today,
        paidAt: new Date(),
      },
      select: { id: true },
    });
    await tx.creditTransaction.create({
      data: {
        leaseId,
        type: 'APPLIED',
        amountPaise: -amountPaise,
        paymentId: payment.id,
        occurredOn: today,
      },
    });
    await payInvoice(tx, invoice, {
      id: payment.id,
      appliedPaise: amountPaise,
      occurredOn: today,
    });
    balancePaise -= amountPaise;
    applied.push({
      invoiceId: invoice.id,
      number: invoice.number,
      paymentId: payment.id,
      amountPaise,
    });
  }

  if (applied.length > 0) {
    await tx.lease.update({
      where: { id: leaseId },
      // A decrement, not `set`: if a caller ever forgot the lock, Lease_money (balance >= 0)
      // would stop credit being spent twice instead of one update silently losing the other.
      data: { creditBalancePaise: { decrement: lease.creditBalancePaise - balancePaise } },
    });
  }

  // Credit that appears after the lease ended joins the deposit being settled, so there's one
  // balance to settle (§2.7). Only IN_SETTLEMENT: while endLease itself runs the deposit is
  // still PENDING or HELD, and it sweeps at the end. Once the deposit is SETTLED, or if there
  // never was one, the credit stays on the lease to be refunded from there (piece 27): a
  // finished settlement isn't reopened, and no deposit is created after the end.
  if (balancePaise > 0 && lease.deposit?.status === 'IN_SETTLEMENT') {
    const sweep = await sweepCredit(tx, { leaseId, depositId: lease.deposit.id, today });
    return { applied, balancePaise: 0, sweptPaise: balancePaise, sweep };
  }
  // Otherwise whatever is left waits for the next invoice, or for the lease to end.
  return { applied, balancePaise, sweptPaise: 0, sweep: null };
}
