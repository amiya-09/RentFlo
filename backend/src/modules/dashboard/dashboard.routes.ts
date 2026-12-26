import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getDashboardHandler } from './dashboard.controller.js';

// Mounted at /api/v1/dashboard (app.ts). Owner-only, guarded on the whole router: the counts are
// over every lease.
export const dashboardRouter = Router();

dashboardRouter.use(requireAuth, requireRole('OWNER'));

dashboardRouter.get('/', getDashboardHandler);
