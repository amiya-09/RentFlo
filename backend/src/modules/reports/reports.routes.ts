import { Router } from 'express';
import { limitReports } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { getReportHandler } from './reports.controller.js';

// Mounted at /api/v1/reports (app.ts). Owner-only, guarded on the whole router.
export const reportsRouter = Router();

reportsRouter.use(requireAuth, requireRole('OWNER'));

reportsRouter.get('/:type', limitReports, getReportHandler);
