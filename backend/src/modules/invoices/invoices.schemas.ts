import { z } from 'zod';
import { InvoiceStatus, InvoiceType } from '../../../generated/prisma/enums.js';
import { monthSchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import {
  INT32_MAX,
  positivePaiseSchema,
  queryFlagSchema,
  queryFlagValueSchema,
  reasonSchema,
} from '../../lib/validation.js';
import { CHARGE_LINE_KINDS } from './invoices.rules.js';

// Lowercased, as in leases.schemas.ts: Postgres returns uuids lowercase.
const idSchema = z.uuid().transform((id) => id.toLowerCase());

// Made once by the form when it opens and sent with every try (invoices.requestId.ts). Optional,
// so a client that doesn't send one still works, only without the protection.
const requestIdSchema = idSchema.optional();

export const MAX_CHARGE_LINES = 20;

const chargeLineSchema = z.strictObject({
  kind: z.enum(CHARGE_LINE_KINDS),
  description: z.string().trim().min(1).max(200),
  amountPaise: positivePaiseSchema,
});

// POST /invoices: a CHARGE invoice (a missed charge, damages after move-out). Strict, unlike
// the other create bodies, which strip unknown keys: this is money, and a client sending a
// field the API doesn't take (e.g. dueDate, which follows SPEC's offset rule instead) should
// hear about it, not have it silently ignored.
export const createChargeBodySchema = z
  .strictObject({
    requestId: requestIdSchema,
    leaseId: idSchema,
    lines: z.array(chargeLineSchema).min(1).max(MAX_CHARGE_LINES),
  })
  // Each line fits in an Int32, but their sum might not: Postgres would then fail with
  // "integer out of range", a 500. Pointed at the list, which the form shows as a whole.
  .superRefine((body, ctx) => {
    const total = body.lines.reduce((sum, line) => sum + line.amountPaise, 0);
    if (total > INT32_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['lines'],
        message: `The lines add up to more than one invoice can hold (${INT32_MAX} paise)`,
      });
    }
  });

export type CreateChargeBody = z.infer<typeof createChargeBodySchema>;

// POST /invoices/generate: the RENT invoice for one month ("2026-12"). Strict, like the
// charge body. `month` becomes the month's 1st (monthSchema).
export const generateRentBodySchema = z.strictObject({
  leaseId: idSchema,
  month: monthSchema,
});

export type GenerateRentBody = z.infer<typeof generateRentBodySchema>;

// POST /invoices/:id/credit-notes. The limit (the total minus earlier credit notes) needs
// the stored invoice, so the service checks it.
export const createCreditNoteBodySchema = z.strictObject({
  requestId: requestIdSchema,
  amountPaise: positivePaiseSchema,
  reason: reasonSchema,
});

export type CreateCreditNoteBody = z.infer<typeof createCreditNoteBodySchema>;

// POST /invoices/:id/void
export const voidInvoiceBodySchema = z.strictObject({ reason: reasonSchema });

export type VoidInvoiceBody = z.infer<typeof voidInvoiceBodySchema>;

// GET /invoices. Every filter is optional; `overdue` left out lists both kinds.
export const listInvoicesQuerySchema = pageQuerySchema.extend({
  status: z.enum(InvoiceStatus).optional(),
  type: z.enum(InvoiceType).optional(),
  overdue: queryFlagValueSchema.optional(),
  leaseId: z.uuid().optional(),
  tenantId: z.uuid().optional(), // any roster member, so a co-tenant's shared invoices too
  buildingId: z.uuid().optional(),
  // The billing period, not the issue date: only RENT invoices have one (piece 21).
  month: monthSchema.optional(),
});

export type ListInvoicesQuery = z.infer<typeof listInvoicesQuerySchema>;

// GET /me/invoices (the tenant portal). Every filter is optional. No tenantId: whose invoices
// comes from the token.
export const listMyInvoicesQuerySchema = pageQuerySchema.extend({
  status: z.enum(InvoiceStatus).optional(),
  unpaid: queryFlagSchema, // true: what I owe, which is two statuses (ISSUED, PARTIALLY_PAID)
  leaseId: z.uuid().optional(),
});

export type ListMyInvoicesQuery = z.infer<typeof listMyInvoicesQuerySchema>;
