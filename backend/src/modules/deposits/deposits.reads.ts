import type { Prisma } from '../../../generated/prisma/client.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';

// The reads that decide what a deduction or a settle may do. In their own module so the race
// tests can pause a request right after one (vi.mock only intercepts calls between modules).

// The deposit as it stands. PRECONDITION when deciding anything from it: the caller holds its
// Lease FOR UPDATE (ARCHITECTURE §1), the only lock that writers of this row take.
export async function readSettlement(tx: Prisma.TransactionClient, depositId: string) {
  return tx.deposit.findUniqueOrThrow({
    where: { id: depositId },
    select: { id: true, leaseId: true, status: true, balancePaise: true },
  });
}

// The rent and charges the lease still owes, oldest first (the order credit pays in). Not
// DEPOSIT invoices: once the lease has ended, an unpaid one is CLOSED, and the deposit can't
// pay itself.
export async function readUnpaid(db: Prisma.TransactionClient, leaseId: string) {
  const rows = await db.invoice.findMany({
    where: { leaseId, status: { in: [...UNPAID_INVOICE_STATUSES] }, type: { not: 'DEPOSIT' } },
    select: {
      id: true,
      number: true,
      type: true,
      dueDate: true,
      totalPaise: true,
      paidPaise: true,
      lines: { select: { description: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
      // Razorpay orders in progress: their money is promised to the invoice (§2.7).
      payments: { where: { status: 'PENDING' }, select: { amountPaise: true } },
    },
    orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
  });
  return rows.map(({ lines, payments, ...row }) => {
    const duePaise = row.totalPaise - row.paidPaise;
    const pendingPaise = payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
    return {
      ...row,
      description: lines[0]?.description ?? null,
      duePaise,
      availablePaise: duePaise - pendingPaise,
    };
  });
}
