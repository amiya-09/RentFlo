import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { createTenantBodySchema, tenantIdParamsSchema } from './tenants.schemas.js';
import { createTenant, resendInvite, tenantNotFound } from './tenants.service.js';

export async function createTenantHandler(req: Request, res: Response): Promise<void> {
  const body = createTenantBodySchema.parse(req.body); // ZodError → 400
  const result = await createTenant(body, getAuth(req), clientIp(req));
  res.status(201).json(result);
}

export async function resendInviteHandler(req: Request, res: Response): Promise<void> {
  // A malformed id can't match any tenant, so it's a 404 like an unknown one (and never
  // reaches Postgres, where the ::uuid cast would fail with a 500).
  const params = tenantIdParamsSchema.safeParse(req.params);
  if (!params.success) {
    throw tenantNotFound();
  }
  const invite = await resendInvite(params.data.id, getAuth(req), clientIp(req));
  res.status(200).json({ invite });
}
