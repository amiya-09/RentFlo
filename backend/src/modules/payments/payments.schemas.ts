import { z } from 'zod';
import { PaymentMethod, PaymentStatus } from '../../../generated/prisma/enums.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import {
  INT32_MAX,
  positivePaiseSchema,
  queryFlagSchema,
  queryFlagValueSchema,
  reasonSchema,
} from '../../lib/validation.js';
import { MIN_ONLINE_PAYMENT_PAISE, OFFLINE_METHODS } from './payments.rules.js';

// Lowercased, as in leases.schemas.ts: Postgres returns uuids lowercase.
const idSchema = z.uuid().transform((id) => id.toLowerCase());

// POST /invoices/:id/payments: money the Owner received outside the app. Strict, like every
// money body. Whether the payer is on the lease and the day isn't in the future need stored
// values, so the service checks those.
export const recordPaymentBodySchema = z.strictObject({
  method: z.enum(OFFLINE_METHODS),
  amountPaise: positivePaiseSchema,
  paidOn: dateOnlySchema,
  // UTR or cheque number. Optional for every method: the Owner may not have it at hand, and
  // that mustn't stop the money being recorded.
  reference: z.string().trim().min(1).max(100).optional(),
  payerTenantId: idSchema,
  // Made once by the form when it opens and sent with every try, so a double click or a
  // retry after a timeout returns the first payment instead of recording a second. Required:
  // if it were optional, a client that forgot it would lose the protection silently.
  requestId: idSchema,
});

export type RecordPaymentBody = z.infer<typeof recordPaymentBodySchema>;

// POST /payments/:id/reverse
export const reversePaymentBodySchema = z.strictObject({ reason: reasonSchema });

export type ReversePaymentBody = z.infer<typeof reversePaymentBodySchema>;

// POST /payments/:id/resolve-capture-problem: what the Owner did about it.
export const resolveCaptureProblemBodySchema = z.strictObject({ note: reasonSchema });

export type ResolveCaptureProblemBody = z.infer<typeof resolveCaptureProblemBodySchema>;

// POST /me/invoices/:id/pay (the tenant portal). How much is still free needs stored values, so
// checkout checks that.
export const startCheckoutBodySchema = z.strictObject({
  amountPaise: z
    .number()
    .int()
    .min(MIN_ONLINE_PAYMENT_PAISE, 'The least you can pay online is ₹1.')
    .max(INT32_MAX),
  // Their answer to 409 PAYMENT_NEEDS_CHECK: pay anyway. The portal must never send it unasked.
  confirmNeedsCheck: z.boolean().default(false),
});

export type StartCheckoutBody = z.infer<typeof startCheckoutBodySchema>;

// POST /me/payments/:id/verify: what Razorpay's window gave the browser. Not its order id: we
// check the signature against the one we stored.
export const verifyCheckoutBodySchema = z.strictObject({
  razorpayPaymentId: z.string().min(1).max(100),
  razorpaySignature: z.string().min(1).max(200),
});

export type VerifyCheckoutBody = z.infer<typeof verifyCheckoutBodySchema>;

// GET /payments. Every filter is optional.
export const listPaymentsQuerySchema = pageQuerySchema
  .extend({
    from: dateOnlySchema.optional(), // the day the money arrived, both ends included
    to: dateOnlySchema.optional(),
    method: z.enum(PaymentMethod).optional(),
    status: z.enum(PaymentStatus).optional(),
    payerTenantId: z.uuid().optional(),
    leaseId: z.uuid().optional(),
    buildingId: z.uuid().optional(),
    // false: only money received. true: only credit and deposit entries. Left out: both.
    internal: queryFlagValueSchema.optional(),
    // true: only online payments Razorpay captured differently that the Owner hasn't resolved.
    captureProblem: queryFlagValueSchema.optional(),
    // true: only online payments that came too late for their invoice, so some became credit.
    lateCapture: queryFlagValueSchema.optional(),
  })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    path: ['to'],
    message: "'to' can't be before 'from'",
  });

export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;

// GET /me/payments (the tenant portal). No tenantId: whose payments comes from the token.
export const listMyPaymentsQuerySchema = pageQuerySchema.extend({
  leaseId: z.uuid().optional(),
  mine: queryFlagSchema, // true: only the ones I made; otherwise everyone's on my leases
});

export type ListMyPaymentsQuery = z.infer<typeof listMyPaymentsQuerySchema>;
