import { Router } from 'express';
import { requireActiveTenant } from '../../middleware/requireActiveTenant.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getMyLeaseHandler, listMyLeasesHandler } from '../leases/leases.controller.js';

// The tenant portal, mounted at /api/v1/me (app.ts). Guarded on the whole router: a valid
// token, the TENANT role (an Owner gets 403), then an active Tenant row found from the
// token's user id (disabled or archived → 401). Every handler takes the tenant id from
// there (getTenantId), never from the request. Each feature keeps its handlers in its own
// module; later phases mount invoices, payments and maintenance here.
export const meRouter = Router();

meRouter.use(requireAuth, requireRole('TENANT'), requireActiveTenant);

meRouter.get('/leases', listMyLeasesHandler);
meRouter.get('/leases/:id', getMyLeaseHandler);
