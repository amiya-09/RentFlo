import { z } from 'zod';
import type { OutgoingPaymentMethod } from '../../../generated/prisma/enums.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { positivePaiseSchema, reasonSchema } from '../../lib/validation.js';

// The bodies of both refunds (piece 27c): POST /deposits/:id/refunds and
// POST /leases/:id/credit/refunds, and of undoing one.

// Lowercased, as in leases.schemas.ts: Postgres returns uuids lowercase.
const idSchema = z.uuid().transform((id) => id.toLowerCase());

// How the Owner paid the money back. A subset of OutgoingPaymentMethod (the column's enum,
// shared with expenses): cheques and cards aren't how a landlord returns a deposit.
export const REFUND_METHODS = [
  'CASH',
  'UPI',
  'BANK_TRANSFER',
] as const satisfies readonly OutgoingPaymentMethod[];

export const refundBodySchema = z
  .strictObject({
    // Made once by the form when it opens and sent with every try, so a double click or a
    // retry returns the first refund instead of paying out twice (as for payments).
    requestId: idSchema,
    amountPaise: positivePaiseSchema, // ₹0 is refused: nothing was paid, so there's nothing to record
    method: z.enum(REFUND_METHODS),
    paidOn: dateOnlySchema, // the day the money left; between the move-out day and today
    payeeTenantId: idSchema, // any member of the lease; roommates get one refund each
    reference: z.string().trim().min(1).max(100).optional(),
  })
  // Stricter than money received: the Owner made this transfer and has its UTR in their
  // banking app, and the row can't be edited later. Cash has none.
  .superRefine((body, ctx) => {
    if (body.method !== 'CASH' && body.reference === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reference'],
        message:
          'Enter the UTR of the transfer, so the tenants can match it to their bank statement.',
      });
    }
  });

export type RefundBody = z.infer<typeof refundBodySchema>;

// POST …/refunds/:refundId/reverse
export const reverseRefundBodySchema = z.strictObject({ reason: reasonSchema });

export type ReverseRefundBody = z.infer<typeof reverseRefundBodySchema>;
