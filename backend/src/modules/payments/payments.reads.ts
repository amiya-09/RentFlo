import type { Prisma } from '../../../generated/prisma/client.js';

// The read that decides how a payment is split. In its own module so the race tests can
// pause a request right after it (vi.mock only intercepts calls between modules).
//
// PRECONDITION: the caller holds the invoice's Lease FOR UPDATE, so nobody can pay, credit
// or void the invoice between this read and the caller's writes.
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
