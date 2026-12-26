import { z } from 'zod';
import type { LeaseDetail } from '@/api/leases';
import { rupeesSchema } from '@/lib/forms';
import { formatPaise } from '@/lib/money';

// The rules of POST /leases/:id/deposit-amount, for the form.

export function depositChangeSchema(currentPaise: number) {
  return z.object({
    depositPaise: rupeesSchema({ allowZero: true }).refine((paise) => paise !== currentPaise, {
      error: `The deposit is already ${formatPaise(currentPaise)}.`,
    }),
    reason: z.string().trim().min(1, 'Say why.').max(500, 'At most 500 characters.'),
  });
}

// What the change will do, in the server's own terms: everything is counted from what the
// deposit holds now, not from the old amount. ₹20,000 held of ₹30,000, changed to ₹40,000,
// bills ₹20,000 (not ₹10,000): the unpaid ₹10,000 is on an invoice that stops being collected.
export function depositChangeText(
  lease: Pick<LeaseDetail, 'deposit' | 'creditBalancePaise'>,
  toPaise: number,
): string {
  const { deposit, creditBalancePaise: credit } = lease;
  const heldPaise = deposit?.balancePaise ?? 0;
  const stops =
    deposit?.status === 'PENDING' ? ' The current deposit invoice stops being collected.' : '';
  if (toPaise > heldPaise) {
    const paidByCredit =
      credit === 0 ? '' : ` The lease's credit (${formatPaise(credit)}) pays towards it first.`;
    return `Bills ${formatPaise(toPaise - heldPaise)} on a new deposit invoice.${paidByCredit}${stops}`;
  }
  if (toPaise < heldPaise) {
    return `Moves ${formatPaise(heldPaise - toPaise)} from the deposit to the lease's credit, which pays unpaid invoices first.${stops}`;
  }
  return `The deposit holds exactly that already, so nothing new is billed.${stops}`;
}
