import type { Prisma } from '../../../generated/prisma/client.js';

// The reads that decide how a payment is split, and whether one can be reversed. In their own
// module so the race tests can pause a request right after one (vi.mock only intercepts
// calls between modules).
//
// PRECONDITION for both: the caller holds the invoice's Lease FOR UPDATE, so nobody can pay,
// credit, void or reverse anything on it between this read and the caller's writes. For a
// deduction's reversal, also the Lease of the deposit it came from.

export async function readPayable(tx: Prisma.TransactionClient, invoiceId: string) {
  const invoice = await tx.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: {
      id: true,
      leaseId: true,
      number: true,
      type: true,
      status: true,
      totalPaise: true,
      paidPaise: true,
      // Razorpay orders in progress: their money is promised to this invoice (§2.7).
      payments: { where: { status: 'PENDING' }, select: { amountPaise: true } },
    },
  });
  const pendingPaise = invoice.payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
  return {
    invoice,
    availablePaise: invoice.totalPaise - invoice.paidPaise - pendingPaise,
  };
}

export async function readReversal(tx: Prisma.TransactionClient, paymentId: string) {
  return tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      method: true,
      status: true,
      amountPaise: true,
      appliedPaise: true,
      receiptNumber: true,
      invoice: {
        select: {
          id: true,
          leaseId: true,
          number: true,
          type: true,
          status: true,
          closedAt: true,
          totalPaise: true,
          paidPaise: true,
          lease: {
            select: {
              creditBalancePaise: true,
              deposit: { select: { id: true, status: true, balancePaise: true } },
            },
          },
        },
      },
      // A deduction: the deposit it came from. Usually the invoice's lease's own, but a
      // renewal's deposit pays the leases it renews too (piece 28c).
      depositTransactions: {
        where: { type: 'DEDUCTION' },
        select: { deposit: { select: { id: true, status: true, balancePaise: true } } },
      },
    },
  });
}
