import { z } from 'zod';
import { emailSchema, indianMobileSchema } from '../../lib/validation.js';

export const createTenantBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: emailSchema,
  phone: indianMobileSchema.optional(),
  // Send the invite now (default) or later with POST /tenants/:id/invite.
  sendInvite: z.boolean().default(true),
});

// z.infer gives the type *after* parsing (the schema's output). Because of .default(true),
// `sendInvite` is `boolean` here, never undefined, so the service needn't handle a missing
// value. The input type (z.input) would have `sendInvite?: boolean`.
export type CreateTenantBody = z.infer<typeof createTenantBodySchema>;

export const tenantIdParamsSchema = z.object({ id: z.uuid() });
