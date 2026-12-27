import { z } from 'zod';
import { LeaseStatus } from '../../../generated/prisma/enums.js';
import type { ErrorDetail } from '../../lib/AppError.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import {
  nonNegativePaiseSchema,
  positivePaiseSchema,
  queryFlagValueSchema,
  reasonSchema,
} from '../../lib/validation.js';

// A roster has one primary and at most 9 co-tenants (10 people on one lease).
export const MAX_CO_TENANTS = 9;

// Ids are lowercased: Postgres treats "ABC…" and "abc…" as the same uuid, so the duplicate
// check below and the lookup of locked rows (which Postgres returns lowercase) must too.
const idSchema = z.uuid().transform((id) => id.toLowerCase());

// The roster fields, shared by POST /leases and PUT /leases/:id/tenants.
const rosterFields = {
  primaryTenantId: idSchema,
  coTenantIds: z.array(idSchema).max(MAX_CO_TENANTS),
};

interface RosterIds {
  primaryTenantId: string;
  coTenantIds: string[];
}

// Each repeated person on a roster, pointed at the second copy (`coTenantIds[i]`), so the
// form marks that picker. Returned as plain { path, message } issues for a superRefine.
function rosterDuplicates(body: RosterIds): ErrorDetail[] {
  const issues: ErrorDetail[] = [];
  // Set<T>: a collection of unique values with a fast `has` check. Here: the ids already
  // seen, starting with the primary, so a second copy of anyone is caught in one pass.
  const seen = new Set<string>([body.primaryTenantId]);
  body.coTenantIds.forEach((id, index) => {
    if (seen.has(id)) {
      issues.push({
        path: ['coTenantIds', index],
        message:
          id === body.primaryTenantId
            ? 'The primary tenant is already on the lease'
            : 'This tenant is already on the lease',
      });
    }
    seen.add(id);
  });
  return issues;
}

const noticePeriodDaysSchema = z.number().int().min(0).max(365);
const termsSchema = z.string().trim().min(1).max(5000);

// POST /leases: a DRAFT with its roster. Rent and deposit are required, not copied from the
// flat's defaults: the contract states its own numbers, and a forgotten deposit can't
// silently become ₹0 (the form pre-fills them from GET /flats/:id). Unknown keys are
// stripped, as in every create body.
export const createLeaseBodySchema = z
  .object({
    flatId: idSchema,
    primaryTenantId: rosterFields.primaryTenantId,
    coTenantIds: rosterFields.coTenantIds.default([]),
    startDate: dateOnlySchema,
    endDate: dateOnlySchema,
    monthlyRentPaise: positivePaiseSchema,
    depositPaise: nonNegativePaiseSchema,
    noticePeriodDays: noticePeriodDaysSchema.default(30),
    terms: termsSchema.optional(),
  })
  // Rules that need two fields. Each issue's path points at the field the form should
  // mark: the second copy of a repeated tenant, or endDate.
  .superRefine((body, ctx) => {
    if (body.endDate < body.startDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: 'End date must be on or after the start date',
      });
    }
    for (const issue of rosterDuplicates(body)) {
      ctx.addIssue({ code: 'custom', ...issue });
    }
  });

export type CreateLeaseBody = z.infer<typeof createLeaseBodySchema>;

// PATCH /leases/:id (DRAFT only). Same rules as every PATCH: absent = leave it, `{}` or an
// unknown key is a 400 (strict). Only `terms` can be cleared with null. Not editable:
// flatId (a wrong flat means cancel and create again; a lease's flat never changes), the
// status (its own endpoints) and the roster (PUT /leases/:id/tenants).
export const updateLeaseBodySchema = z
  .strictObject({
    startDate: dateOnlySchema,
    endDate: dateOnlySchema,
    monthlyRentPaise: positivePaiseSchema,
    depositPaise: nonNegativePaiseSchema,
    noticePeriodDays: noticePeriodDaysSchema,
    terms: termsSchema.nullable(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change')
  // Both dates sent: checked here, as in create. Only one sent: the service checks it
  // against the stored other date, under the lease lock.
  .superRefine((body, ctx) => {
    if (body.startDate && body.endDate && body.endDate < body.startDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: 'End date must be on or after the start date',
      });
    }
  });

export type UpdateLeaseBody = z.infer<typeof updateLeaseBodySchema>;

// PUT /leases/:id/tenants: the whole new roster (DRAFT only). Strict, and coTenantIds is
// required: with a default of [] a client that forgot the key would silently remove every
// roommate, so an empty roster of co-tenants must be sent on purpose.
export const replaceLeaseTenantsBodySchema = z
  .strictObject(rosterFields)
  .superRefine((body, ctx) => {
    for (const issue of rosterDuplicates(body)) {
      ctx.addIssue({ code: 'custom', ...issue });
    }
  });

export type ReplaceLeaseTenantsBody = z.infer<typeof replaceLeaseTenantsBodySchema>;

// POST /leases/:id/notice. Strict: the move-out date is the only thing it takes.
export const recordNoticeBodySchema = z.strictObject({ moveOutDate: dateOnlySchema });

export type RecordNoticeBody = z.infer<typeof recordNoticeBodySchema>;

// POST /leases/:id/cancel. The reason is optional, and so is the body.
export const cancelLeaseBodySchema = z.strictObject({ reason: reasonSchema.optional() });

export type CancelLeaseBody = z.infer<typeof cancelLeaseBodySchema>;

// POST /leases/:id/end. `moveOutDate` is the actual last day, always sent, even under notice:
// the form fills in the notice's date, and the Owner confirms it. Strict: this issues
// documents that can't be taken back.
export const endLeaseBodySchema = z.strictObject({
  moveOutDate: dateOnlySchema,
  note: reasonSchema.optional(),
});

export type EndLeaseBody = z.infer<typeof endLeaseBodySchema>;

// GET /leases/:id/end-preview?moveOutDate=
export const endPreviewQuerySchema = z.object({ moveOutDate: dateOnlySchema });

// POST /leases/:id/back-out (piece 28d). No last day to send: it's always the day before the
// start. The note is optional, and so is the body.
export const backOutBodySchema = z.strictObject({ note: reasonSchema.optional() }).optional();

export type BackOutBody = z.infer<typeof backOutBodySchema>;

// POST /leases/:id/deposit-amount (piece 28e): the new amount the lease requires, and why.
// The reason goes on the release and the voided invoice, and in the audit row.
export const changeDepositBodySchema = z.strictObject({
  depositPaise: nonNegativePaiseSchema,
  reason: reasonSchema,
});

export type ChangeDepositBody = z.infer<typeof changeDepositBodySchema>;

// POST /leases/:id/renew takes no body: the renewal copies the lease, and the new draft is
// then edited with PATCH /leases/:id and PUT /leases/:id/tenants. Any key is a 400, so a
// client that tries to send a new rent here learns it can't, instead of silently getting
// the old one. No body at all (undefined) is fine.
export const renewLeaseBodySchema = z
  .strictObject(
    {},
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? 'Renew takes no body. Change the new draft with PATCH /leases/:id or PUT /leases/:id/tenants.'
          : undefined,
    },
  )
  .optional();

// ?expiringWithinDays=N, 0–365. Parsed strictly from the string rather than with
// z.coerce.number(), which turns "" into 0 and would make `?expiringWithinDays=` silently
// mean "today only". .pipe() hands the regex-checked, transformed number to a second schema:
// the input type is string, the output type is number.
export const expiringWithinDaysSchema = z
  .string()
  .regex(/^\d{1,3}$/, 'Must be a whole number of days')
  .transform(Number)
  .pipe(z.number().max(365));

// GET /leases. `tenantId` matches any roster member, primary or co-tenant.
export const listLeasesQuerySchema = pageQuerySchema.extend({
  status: z.enum(LeaseStatus).optional(),
  flatId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
  expiringWithinDays: expiringWithinDaysSchema.optional(),
  // Under notice with the move-out date passed, so the Owner still has to end them.
  needsEnding: queryFlagValueSchema.optional(),
  // Ended, with credit that nothing will use, so the Owner has to refund it.
  creditToRefund: queryFlagValueSchema.optional(),
  // Live, with last month's rent never billed, or this month's once the generation day has come.
  rentUnbilled: queryFlagValueSchema.optional(),
  // A renewal draft whose first activation day has come, the lease it renews still live.
  renewalReady: queryFlagValueSchema.optional(),
});

export type ListLeasesQuery = z.infer<typeof listLeasesQuerySchema>;
