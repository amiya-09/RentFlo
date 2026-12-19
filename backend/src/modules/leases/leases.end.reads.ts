import type { Prisma } from '../../../generated/prisma/client.js';
import { pendingPayments } from '../payments/payments.pending.js';
import type { BilledRent } from './leases.moveOut.js';

// Everything that decides what ending a lease does, in one read. In its own module so the race
// tests can pause a request right after it (vi.mock only intercepts calls between modules).
//
// PRECONDITION in endLease: the Lease is held FOR UPDATE, so nobody can bill, credit, pay or
// renew this lease between this read and the writes it decides. The preview reads without the
// lock: it only shows what would happen, and endLease plans again.
export async function readMoveOut(tx: Prisma.TransactionClient, leaseId: string) {
  const lease = await tx.lease.findUnique({
    where: { id: leaseId },
    select: {
      id: true,
      status: true,
      startDate: true,
      moveOutDate: true,
      monthlyRentPaise: true,
      depositPaise: true,
      creditBalancePaise: true,
      deposit: { select: { id: true, status: true, balancePaise: true } },
      // At most one that isn't CANCELLED (Lease_one_renewal_per_lease).
      renewals: {
        where: { status: { not: 'CANCELLED' } },
        select: { startDate: true },
        take: 1,
      },
      invoices: {
        where: { type: 'RENT' },
        select: {
          id: true,
          number: true,
          status: true,
          periodStart: true,
          periodEnd: true,
          totalPaise: true,
          creditNotes: { where: { type: 'CREDIT_NOTE' }, select: { amountPaise: true } },
        },
      },
    },
  });
  if (lease === null) {
    return null;
  }
  const { invoices, renewals, ...rest } = lease;
  return {
    ...rest,
    renewalDraft: renewals[0] ?? null,
    rentInvoices: invoices.map(
      ({ creditNotes, periodStart, periodEnd, ...invoice }): BilledRent => {
        // issueInvoice can't write a RENT invoice without its period (a compile-time rule).
        if (periodStart === null || periodEnd === null) {
          throw new Error(`Rent invoice ${invoice.id} has no billing period`);
        }
        return {
          ...invoice,
          periodStart,
          periodEnd,
          creditedPaise: creditNotes.reduce((sum, note) => sum + note.amountPaise, 0),
        };
      },
    ),
  };
}

export type MoveOutRead = NonNullable<Awaited<ReturnType<typeof readMoveOut>>>;

// The lease's deposit invoice if any of it is still unpaid, with the online payments in
// progress on it (checkNoPendingPayment).
export async function readUnpaidDepositInvoice(tx: Prisma.TransactionClient, leaseId: string) {
  return tx.invoice.findFirst({
    where: { leaseId, type: 'DEPOSIT', status: { in: ['ISSUED', 'PARTIALLY_PAID'] } },
    select: {
      id: true,
      number: true,
      status: true,
      totalPaise: true,
      paidPaise: true,
      payments: pendingPayments,
    },
  });
}
