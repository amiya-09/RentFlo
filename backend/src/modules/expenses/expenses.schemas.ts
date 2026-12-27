import { z } from 'zod';
import { ExpenseCategory, type OutgoingPaymentMethod } from '../../../generated/prisma/enums.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import {
  idSchema,
  positivePaiseSchema,
  queryFlagSchema,
  reasonSchema,
} from '../../lib/validation.js';

// How the Owner paid. RAZORPAY is missing on purpose: it only sends refunds back.
export const EXPENSE_METHODS = [
  'CASH',
  'UPI',
  'BANK_TRANSFER',
  'CHEQUE',
  'CARD',
] as const satisfies readonly OutgoingPaymentMethod[];

const fields = {
  category: z.enum(ExpenseCategory),
  amountPaise: positivePaiseSchema,
  incurredOn: dateOnlySchema, // not after today (checked in the service, in the Owner's time zone)
  description: z.string().trim().min(1).max(500),
  paymentMethod: z.enum(EXPENSE_METHODS),
};
const payee = z.string().trim().min(1).max(100);

export const createExpenseBodySchema = z.strictObject({
  // Made once by the form when it opens and sent with every try, so a double click or a retry
  // records one expense (as for payments).
  requestId: idSchema,
  ...fields,
  payee: payee.optional(),
  // All optional: with none, it's a cost of the whole business. A flat or a request brings its
  // own building along, so the form needn't send it.
  buildingId: idSchema.optional(),
  flatId: idSchema.optional(),
  maintenanceRequestId: idSchema.optional(),
});
export type CreateExpenseBody = z.infer<typeof createExpenseBodySchema>;

// Absent = leave it, null = clear it, as on every PATCH.
export const updateExpenseBodySchema = z
  .strictObject({
    ...fields,
    payee: payee.nullable(),
    buildingId: idSchema.nullable(),
    flatId: idSchema.nullable(),
    maintenanceRequestId: idSchema.nullable(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');
export type UpdateExpenseBody = z.infer<typeof updateExpenseBodySchema>;

export const voidExpenseBodySchema = z.strictObject({ reason: reasonSchema });

export const listExpensesQuerySchema = z
  .strictObject({
    ...pageQuerySchema.shape,
    from: dateOnlySchema.optional(), // both days included
    to: dateOnlySchema.optional(),
    category: z.enum(ExpenseCategory).optional(),
    buildingId: z.uuid().optional(),
    flatId: z.uuid().optional(),
    maintenanceRequestId: z.uuid().optional(),
    includeVoided: queryFlagSchema,
  })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    path: ['to'],
    message: "The end date can't be before the start date.",
  });
export type ListExpensesQuery = z.infer<typeof listExpensesQuerySchema>;
