import { z } from 'zod';
import { checkRange, rangeFields } from '../analytics/analytics.schemas.js';

export const REPORT_TYPES = [
  'monthly-collections',
  'income',
  'expenses',
  'occupancy',
  'tenants',
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export const reportParamsSchema = z.object({ type: z.enum(REPORT_TYPES) });

// GET /reports/:type. Without from and to: this month so far.
export const reportQuerySchema = z
  .strictObject({ format: z.enum(['pdf', 'xlsx']), ...rangeFields })
  .superRefine(checkRange);
export type ReportQuery = z.infer<typeof reportQuerySchema>;
