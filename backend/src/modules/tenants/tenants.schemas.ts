import { z } from 'zod';
import { pageQuerySchema } from '../../lib/pagination.js';
import { emailSchema, indianMobileSchema, queryFlagSchema } from '../../lib/validation.js';

const name = z.string().trim().min(1).max(100);

export const createTenantBodySchema = z.object({
  name,
  email: emailSchema,
  phone: indianMobileSchema.optional(),
  // Send the invite now (default) or later with POST /tenants/:id/invite.
  sendInvite: z.boolean().default(true),
});

// z.infer gives the type *after* parsing (the schema's output). Because of .default(true),
// `sendInvite` is `boolean` here, never undefined, so the service needn't handle a missing
// value. The input type (z.input) would have `sendInvite?: boolean`.
export type CreateTenantBody = z.infer<typeof createTenantBodySchema>;

// POST /tenants/:id/email
export const changeEmailBodySchema = z.object({ email: emailSchema });

// GET /tenants. `search` is trimmed; an empty one (`?search=` or spaces) means no search.
export const listTenantsQuerySchema = pageQuerySchema.extend({
  search: z.string().trim().max(100).optional(),
  archived: queryFlagSchema,
});

export type ListTenantsQuery = z.infer<typeof listTenantsQuerySchema>;

// PATCH /tenants/:id. Same rules as property: absent = leave it, null = clear it, `{}` or
// an unknown key is a 400 (strict). Not accepted: email (POST /tenants/:id/email, which may
// need confirming), loginEnabled (only through disable-login / enable-login), archivedAt
// (piece 12), and anything secret. Phones are stored in one form (+91 and 10 digits).
export const updateTenantBodySchema = z
  .strictObject({
    // On User
    name,
    phone: indianMobileSchema.nullable(),
    // On Tenant
    alternatePhone: indianMobileSchema.nullable(),
    permanentAddress: z.string().trim().min(1).max(500).nullable(),
    occupation: z.string().trim().min(1).max(100).nullable(),
    emergencyContactName: z.string().trim().min(1).max(100).nullable(),
    emergencyContactPhone: indianMobileSchema.nullable(),
    notes: z.string().trim().min(1).max(2000).nullable(), // Owner-only, never shown to the tenant
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

export type UpdateTenantBody = z.infer<typeof updateTenantBodySchema>;

// PATCH /me/profile: what a tenant may change about themselves. Anything else (name, email, the
// Owner's notes) is an unknown key, so a 400.
export const updateMyProfileBodySchema = z
  .strictObject({
    phone: indianMobileSchema.nullable(),
    emergencyContactName: z.string().trim().min(1).max(100).nullable(),
    emergencyContactPhone: indianMobileSchema.nullable(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

export type UpdateMyProfileBody = z.infer<typeof updateMyProfileBodySchema>;
