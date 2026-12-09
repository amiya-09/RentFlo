import type { Request, RequestHandler } from 'express';
import { AppError } from '../lib/AppError.js';
import { prisma } from '../lib/prisma.js';
import { getAuth } from './requireAuth.js';

// For the tenant portal (/me), after requireAuth and requireRole('TENANT'). The access token
// carries only the user id and role, so the Tenant row is found by Tenant.userId (unique,
// one indexed lookup per request). A tenant id is never read from the URL, body or query.
//
// Login disabled → 401, the same answer /auth/me gives, so the frontend's "log in again"
// path covers it. Checked on every request, so a disabled tenant's access token (valid for
// up to 15 minutes) stops working at once. Archiving a tenant also disables their login,
// and enable-login refuses an archived tenant, so this one check covers archived too.
export const requireActiveTenant: RequestHandler = async (req, _res, next) => {
  const { userId } = getAuth(req);
  const tenant = await prisma.tenant.findUnique({
    where: { userId },
    select: { id: true, user: { select: { loginEnabled: true } } },
  });
  if (!tenant || !tenant.user.loginEnabled) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  req.tenantId = tenant.id;
  next();
};

// Handlers on /me call this instead of reading req.tenantId: it narrows the optional field
// to a string, and fails safely (401) if a route forgot requireActiveTenant.
export function getTenantId(req: Request): string {
  if (req.tenantId === undefined) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  return req.tenantId;
}
