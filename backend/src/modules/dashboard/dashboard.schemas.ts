import { z } from 'zod';
import { expiringWithinDaysSchema } from '../leases/leases.schemas.js';

// GET /dashboard. The same number of days as GET /leases?expiringWithinDays=, by the same rule:
// the page sends the number its list uses, so "expiring" means the same in both.
export const dashboardQuerySchema = z.strictObject({
  expiringWithinDays: expiringWithinDaysSchema.default(30),
});

export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;
