import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { createTenantHandler, resendInviteHandler } from './tenants.controller.js';

// Mounted at /api/v1/tenants (app.ts). Every route here is Owner-only, so the guard is on
// the whole router, like the Origin check on /auth: a new route can't forget it.
// No Origin check needed: these use a Bearer token, which a cross-site page can't attach.
export const tenantsRouter = Router();

tenantsRouter.use(requireAuth, requireRole('OWNER'));

tenantsRouter.post('/', createTenantHandler);
tenantsRouter.post('/:id/invite', resendInviteHandler);
