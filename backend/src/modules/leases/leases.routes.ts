import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { createLeaseHandler, getLeaseHandler, listLeasesHandler } from './leases.controller.js';

// Mounted at /api/v1/leases (app.ts). Owner-only, guarded on the whole router. The tenant
// portal's own views come later at /me/leases (piece 17).
export const leasesRouter = Router();

leasesRouter.use(requireAuth, requireRole('OWNER'));

leasesRouter.get('/', listLeasesHandler);
leasesRouter.post('/', createLeaseHandler);
leasesRouter.get('/:id', getLeaseHandler);
