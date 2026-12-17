import type { Prisma } from '../../../generated/prisma/client.js';
import { computeInvoiceStatus } from './invoices.rules.js';

// The reads that decide a credit note or a void, and the void's write. In their own module
// so the race tests can pause a request right after one of them (vi.mock only intercepts
// calls between modules).
//
// PRECONDITION for all three: the caller holds the invoice's Lease FOR UPDATE.

// How much earlier credit notes have already taken off this invoice. The database can't
// enforce the limit (a CHECK sees one row, not a sum), so the Lease lock is the only guard.
export async function creditedSoFar(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<number> {
  const sum = await tx.creditTransaction.aggregate({
    where: { invoiceId, type: 'CREDIT_NOTE' },
    _sum: { amountPaise: true },
  });
  return sum._sum.amountPaise ?? 0; // null when there are no rows
}

// Everything on the invoice that a void would contradict.
export async function readVoidState(tx: Prisma.TransactionClient, invoiceId: string) {
  return tx.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: {
      number: true,
      type: true,
      status: true,
      totalPaise: true,
      paidPaise: true,
      periodStart: true,
      payments: { where: { status: 'PENDING' }, select: { amountPaise: true } },
      creditNotes: {
        where: { type: 'CREDIT_NOTE' },
        select: { number: true, amountPaise: true },
        orderBy: { id: 'asc' },
      },
    },
  });
}

export async function writeVoid(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  totalPaise: number,
  reason: string,
): Promise<void> {
  const voidedAt = new Date();
  await tx.invoice.update({
    where: { id: invoiceId },
    data: {
      voidedAt,
      voidReason: reason,
      status: computeInvoiceStatus(totalPaise, 0, voidedAt), // VOID
    },
  });
}
