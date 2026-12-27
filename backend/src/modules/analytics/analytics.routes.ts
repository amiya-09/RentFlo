import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  getExpensesBreakdownHandler,
  getOccupancyHandler,
  getSummaryHandler,
  getTrendHandler,
} from './analytics.controller.js';

// Mounted at /api/v1/analytics (app.ts). Owner-only, guarded on the whole router.
export const analyticsRouter = Router();

analyticsRouter.use(requireAuth, requireRole('OWNER'));

analyticsRouter.get('/summary', getSummaryHandler);
analyticsRouter.get('/collections-trend', getTrendHandler);
analyticsRouter.get('/occupancy', getOccupancyHandler);
analyticsRouter.get('/expenses-breakdown', getExpensesBreakdownHandler);
