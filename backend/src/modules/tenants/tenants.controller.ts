import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { getMyProfile, updateMyProfile } from './myProfile.service.js';
import { archiveTenant, unarchiveTenant } from './tenantArchival.service.js';
import { changeTenantEmail } from './tenantEmail.service.js';
import { disableLogin, enableLogin } from './tenantLogin.service.js';
import {
  changeEmailBodySchema,
  createTenantBodySchema,
  listTenantsQuerySchema,
  updateMyProfileBodySchema,
  updateTenantBodySchema,
} from './tenants.schemas.js';
import {
  createTenant,
  getTenantPage,
  listTenants,
  resendInvite,
  updateTenant,
} from './tenants.service.js';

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

export async function listTenantsHandler(req: Request, res: Response): Promise<void> {
  const query = listTenantsQuerySchema.parse(req.query);
  res.status(200).json(await listTenants(query));
}

export async function getTenantHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  res.status(200).json(await getTenantPage(tenantId)); // { tenant, leases }
}

export async function updateTenantHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  const body = updateTenantBodySchema.parse(req.body);
  res.status(200).json({ tenant: await updateTenant(tenantId, body) });
}

// { tenant, result, cancelledInvites }: changed at once, or waiting for the tenant to confirm.
export async function changeEmailHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  const { email } = changeEmailBodySchema.parse(req.body);
  res.status(200).json(await changeTenantEmail(tenantId, email, getAuth(req), clientIp(req)));
}

// { tenant, sessionsRevoked }: sessionsRevoked is false if Redis failed after the commit
// (the ban still holds; existing sessions end within 15 minutes).
export async function disableLoginHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  res.status(200).json(await disableLogin(tenantId, getAuth(req), clientIp(req)));
}

export async function enableLoginHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  res.status(200).json(await enableLogin(tenantId, getAuth(req), clientIp(req)));
}

// { tenant, sessionsRevoked }, like disable-login: archiving also ends the tenant's access.
export async function archiveTenantHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  res.status(200).json(await archiveTenant(tenantId, getAuth(req), clientIp(req)));
}

export async function unarchiveTenantHandler(req: Request, res: Response): Promise<void> {
  const tenantId = parseIdParam(req.params, 'Tenant');
  res.status(200).json(await unarchiveTenant(tenantId, getAuth(req), clientIp(req)));
}

// ── The tenant portal (/me/profile) ──

export async function getMyProfileHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ profile: await getMyProfile(getTenantId(req)) });
}

export async function updateMyProfileHandler(req: Request, res: Response): Promise<void> {
  const body = updateMyProfileBodySchema.parse(req.body);
  res.status(200).json({ profile: await updateMyProfile(getTenantId(req), body) });
}
