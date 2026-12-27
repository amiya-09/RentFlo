import type { Prisma } from '../../../generated/prisma/client.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';

// The reads that decide how a payment is split, and whether one can be reversed. In their own
// module so the race tests can pause a request right after one (vi.mock only intercepts
// calls between modules).
//
// PRECONDITION for readPayable and readReversal: the caller holds the invoice's Lease FOR
// UPDATE, so nobody can pay, credit, void or reverse anything on it between this read and the
// caller's writes. For a deduction's reversal, also the Lease of the deposit it came from.

// `except`: a pending payment whose own reservation doesn't count, because its money is what is
// being applied (applyCapturedPayment).
export async function readPayable(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  { except }: { except?: string } = {},
) {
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
      payments: {
        where: { status: 'PENDING', ...(except === undefined ? {} : { id: { not: except } }) },
        select: { amountPaise: true },
      },
    },
  });
  const pendingPaise = invoice.payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
  return {
    invoice,
    availablePaise: invoice.totalPaise - invoice.paidPaise - pendingPaise,
  };
}

// An online payment, read under its Lease's FOR UPDATE lock, which this takes: everything that
// finishes one (a capture, a failure) starts here, so they run one after the other.
export async function lockPayment(tx: Prisma.TransactionClient, paymentId: string) {
  // Unlocked: only to learn which lease to lock. A payment never moves to another lease.
  const { invoice } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { invoice: { select: { leaseId: true } } },
  });
  await lockLeaseForUpdate(tx, invoice.leaseId);
  return readOnlinePayment(tx, paymentId);
}

async function readOnlinePayment(tx: Prisma.TransactionClient, paymentId: string) {
  return tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      razorpayOrderId: true,
      razorpayPaymentId: true,
      failureReason: true,
      captureProblem: true,
      paidByTenantId: true,
      invoice: {
        select: {
          id: true,
          number: true,
          leaseId: true,
          lease: { select: { deposit: { select: { status: true } } } },
        },
      },
    },
  });
}

export type OnlinePayment = Awaited<ReturnType<typeof readOnlinePayment>>;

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
