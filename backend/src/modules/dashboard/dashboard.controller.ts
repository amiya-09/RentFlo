import type { Request, Response } from 'express';
import { dashboardQuerySchema } from './dashboard.schemas.js';
import { getDashboard } from './dashboard.service.js';

// GET /dashboard. 200 { counts, unbilledMonths }
export async function getDashboardHandler(req: Request, res: Response): Promise<void> {
  const query = dashboardQuerySchema.parse(req.query);
  res.status(200).json(await getDashboard(query));
}
