import { z } from 'zod';
import { addDays, dateOnlySchema, monthSchema } from '../../lib/dates.js';

export const MAX_RANGE_DAYS = 366; // a year, a leap one too

// ?from&to, both days included. Both or neither: with one, the other would be a guess.
export const rangeFields = {
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
};

// What `superRefine` hands a check: the object so far, and a way to report problems at fields.
export function checkRange(
  { from, to }: { from?: Date | undefined; to?: Date | undefined },
  ctx: z.RefinementCtx,
): void {
  const refuse = (field: 'from' | 'to', message: string) =>
    ctx.addIssue({ code: 'custom', path: [field], message });
  if (from === undefined || to === undefined) {
    if (from !== to) {
      refuse(from === undefined ? 'from' : 'to', 'Choose both days, or neither.');
    }
  } else if (from > to) {
    refuse('to', "The end date can't be before the start date.");
  } else if (addDays(from, MAX_RANGE_DAYS) <= to) {
    refuse('to', `Choose at most ${MAX_RANGE_DAYS} days.`);
  }
}

// GET /analytics/summary. Left out: this month.
export const summaryQuerySchema = z.strictObject({ month: monthSchema.optional() });
export type SummaryQuery = z.infer<typeof summaryQuerySchema>;

// GET /analytics/collections-trend: this many months, the current one included.
export const trendQuerySchema = z.strictObject({
  months: z.coerce.number().int().min(1).max(36).default(12),
});
export type TrendQuery = z.infer<typeof trendQuerySchema>;

// GET /analytics/occupancy and /expenses-breakdown. Left out: this month so far.
export const rangeQuerySchema = z.strictObject(rangeFields).superRefine(checkRange);
export type RangeQuery = z.infer<typeof rangeQuerySchema>;
