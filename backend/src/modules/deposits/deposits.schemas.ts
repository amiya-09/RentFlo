import { z } from 'zod';
import { DepositStatus } from '../../../generated/prisma/enums.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { positivePaiseSchema } from '../../lib/validation.js';

// Lowercased, as in leases.schemas.ts: Postgres returns uuids lowercase.
const idSchema = z.uuid().transform((id) => id.toLowerCase());

// GET /deposits
export const listDepositsQuerySchema = pageQuerySchema.extend({
  status: z.enum(DepositStatus).optional(),
});

export type ListDepositsQuery = z.infer<typeof listDepositsQuerySchema>;

// POST /deposits/:id/deductions: the deposit pays (part of) one unpaid invoice of the lease.
// Strict, like every money body. Whether the invoice is this lease's, still owed, and within
// what the deposit holds need stored values, so the service checks those.
export const deductBodySchema = z.strictObject({
  invoiceId: idSchema,
  amountPaise: positivePaiseSchema,
  // Made once by the form when it opens and sent with every try, so a double click or a retry
  // returns the first deduction instead of making a second (as for payments).
  requestId: idSchema,
});

export type DeductBody = z.infer<typeof deductBodySchema>;
