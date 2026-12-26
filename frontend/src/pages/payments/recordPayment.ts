import { z } from 'zod';
import { OFFLINE_METHODS } from '@/api/payments';
import { isoDateSchema, optionalTextSchema, rupeesSchema } from '@/lib/forms';

// The rules of POST /invoices/:id/payments, for the form. The amount has no upper limit but the
// API's: more than the invoice takes becomes credit, and the form says so before it's sent.
export function recordPaymentSchema(today: string) {
  return z.object({
    amountPaise: rupeesSchema(),
    method: z.enum(OFFLINE_METHODS),
    payerTenantId: z.string().min(1, 'Choose who paid.'),
    paidOn: isoDateSchema('Enter the day it arrived.').refine((day) => day <= today, {
      error: "That day hasn't come yet.",
    }),
    reference: optionalTextSchema(100),
  });
}

export type RecordPaymentInputs = z.input<ReturnType<typeof recordPaymentSchema>>;
export type RecordPaymentValues = z.output<ReturnType<typeof recordPaymentSchema>>;
