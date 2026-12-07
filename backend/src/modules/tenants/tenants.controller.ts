import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { createTenantBodySchema } from './tenants.schemas.js';
import { createTenant, resendInvite } from './tenants.service.js';

export async function createTenantHandler(req: Request, res: Response): Promise<void> {
  const body = createTenantBodySchema.parse(req.body); // ZodError → 400
  const result = await createTenant(body, getAuth(req), clientIp(req));
  res.status(201).json(result);
}

export async function resendInviteHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant'); // malformed or unknown → 404
  const invite = await resendInvite(tenantId, getAuth(req), clientIp(req));
  res.status(200).json({ invite });
}
