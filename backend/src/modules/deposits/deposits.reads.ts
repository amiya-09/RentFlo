import type { Prisma } from '../../../generated/prisma/client.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import type { ChainLease } from '../leases/leases.chain.js';
import { pendingPayments } from '../payments/payments.pending.js';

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

// The rent and charges the tenants still owe on the deposit's lease and every lease it renews
// (piece 28c: the final settlement covers the whole chain), oldest first: by due date, the
// order lease credit pays in. `chain` is readLeaseChain's, ending with the deposit's lease.
// Not DEPOSIT invoices: once a lease has ended (or been renewed), an unpaid one is CLOSED,
// and the deposit can't pay itself.
export async function readUnpaid(db: Prisma.TransactionClient, chain: readonly ChainLease[]) {
  const current = chain.at(-1);
  if (current === undefined) {
    throw new Error("readUnpaid needs at least the deposit's own lease");
  }
  const rows = await db.invoice.findMany({
    where: {
      leaseId: { in: chain.map((lease) => lease.id) },
      status: { in: [...UNPAID_INVOICE_STATUSES] },
      type: { not: 'DEPOSIT' },
    },
    select: {
      id: true,
      leaseId: true,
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
  return rows.map(({ lines, payments, leaseId, ...row }) => {
    const duePaise = row.totalPaise - row.paidPaise;
    const pendingPaise = payments.reduce((sum, payment) => sum + payment.amountPaise, 0);
    // Always found: the query only returns invoices of the chain's leases.
    const lease = chain.find((link) => link.id === leaseId)!;
    return {
      ...row,
      lease: { id: lease.id, startDate: lease.startDate, current: lease.id === current.id },
      description: lines[0]?.description ?? null,
      duePaise,
      availablePaise: duePaise - pendingPaise,
    };
  });
}

// What a deposit change decides from (piece 28e): the lease, its deposit and the DEPOSIT
// invoice still being collected, with any online payment in progress on it. At most one is
// open: every path that issues a DEPOSIT invoice (activation, a renewal's top-up, a change)
// first closes or voids the one before it, or there was none. PRECONDITION: the caller holds
// the Lease FOR UPDATE.
export async function readDepositChange(tx: Prisma.TransactionClient, leaseId: string) {
  return tx.lease.findUnique({
    where: { id: leaseId },
    select: {
      id: true,
      status: true,
      depositPaise: true,
      deposit: { select: { id: true, status: true, balancePaise: true } },
      invoices: {
        where: { type: 'DEPOSIT', status: { in: [...UNPAID_INVOICE_STATUSES] } },
        select: {
          id: true,
          number: true,
          totalPaise: true,
          paidPaise: true,
          payments: pendingPayments,
        },
        orderBy: { id: 'asc' },
      },
    },
  });
}
