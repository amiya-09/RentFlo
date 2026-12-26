import { z } from 'zod';
import { reasonSchema, rupeesSchema } from '@/lib/forms';
import { formatPaise } from '@/lib/money';

// The rules of POST /invoices/:id/credit-notes, for the form. `creditablePaise`: the total less
// earlier credit notes, from the invoice's page. The server checks it again under its lock.
export function creditNoteSchema(creditablePaise: number) {
  return z.object({
    amountPaise: rupeesSchema().refine((paise) => paise <= creditablePaise, {
      error: `At most ${formatPaise(creditablePaise)} can be credited on this invoice.`,
    }),
    reason: reasonSchema,
  });
}
