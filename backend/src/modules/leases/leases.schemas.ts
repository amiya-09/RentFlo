import { z } from 'zod';
import { LeaseStatus } from '../../../generated/prisma/enums.js';
import type { ErrorDetail } from '../../lib/AppError.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { nonNegativePaiseSchema, positivePaiseSchema } from '../../lib/validation.js';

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
    noticePeriodDays: z.number().int().min(0).max(365).default(30),
    terms: z.string().trim().min(1).max(5000).optional(),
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

// GET /leases. `tenantId` matches any roster member, primary or co-tenant.
export const listLeasesQuerySchema = pageQuerySchema.extend({
  status: z.enum(LeaseStatus).optional(),
  flatId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
});

export type ListLeasesQuery = z.infer<typeof listLeasesQuerySchema>;
