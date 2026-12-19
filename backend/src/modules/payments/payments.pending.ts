import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError } from '../../lib/AppError.js';
import { joinList } from '../../lib/joinList.js';
import { formatRupees } from '../../lib/money.js';

// An online payment in progress protects its invoice (piece 30b, ARCHITECTURE §5 "An online
// payment in progress"). Ending a lease, backing out, activating a renewal and changing the
// deposit each stop a DEPOSIT invoice being collected. While someone is paying it at Razorpay
// they refuse, or the money would arrive for an invoice nobody collects any more. Only the
// invoice being stopped counts: a rent invoice stays payable after the lease ends.
//
// PRECONDITION for the four actions: the invoice was read under its Lease's FOR UPDATE lock.
// Checkout will insert its payment under the same lock (piece 35), so none can start between
// this check and the writes. The previews check without the lock.

// The payments in progress on an invoice and who is paying, for a Prisma `select`.
export const pendingPayments = {
  where: { status: 'PENDING' },
  select: {
    amountPaise: true,
    paidBy: { select: { user: { select: { name: true } } } },
  },
  orderBy: { id: 'asc' }, // ids are time-ordered, so the first to start comes first
} satisfies Prisma.Invoice$paymentsArgs;

interface StoppedInvoice {
  number: string;
  payments: { amountPaise: number; paidBy: { user: { name: string } } | null }[];
}

// What the Owner was doing, as the start of "… once it has finished."
export type StoppingAction =
  'End the lease' | 'Back out' | 'Activate the renewal' | 'Change the deposit';

// `invoice` is the DEPOSIT invoice the action would stop, or null when there is none.
export function checkNoPendingPayment(
  invoice: StoppedInvoice | null,
  action: StoppingAction,
): void {
  if (invoice === null) {
    return;
  }
  const pending = invoice.payments.map(({ amountPaise, paidBy }) => ({
    amount: formatRupees(amountPaise),
    payer: paidBy!.user.name, // only online payments are PENDING, and those have a payer (CHECKs)
  }));
  const [first, ...others] = pending;
  if (first === undefined) {
    return;
  }
  const message =
    others.length === 0
      ? `${first.payer}'s online payment of ${first.amount} on ${invoice.number} is in progress. ${action} once it has finished.`
      : `Online payments are in progress on ${invoice.number}: ${joinList(
          pending.map(({ amount, payer }) => `${amount} by ${payer}`),
        )}. ${action} once they have finished.`;
  throw new AppError(409, message, 'PAYMENT_IN_PROGRESS');
}
