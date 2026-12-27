import { z } from 'zod';
import { pageQuerySchema } from '../../lib/pagination.js';
import { queryFlagValueSchema, reasonSchema } from '../../lib/validation.js';

// GET /webhook-events. `open=true`: somebody should still look into it; `open=false`: the rest;
// left out: all of them.
export const listWebhookEventsQuerySchema = z.strictObject({
  ...pageQuerySchema.shape,
  open: queryFlagValueSchema.optional(),
});
export type ListWebhookEventsQuery = z.infer<typeof listWebhookEventsQuerySchema>;

// POST /webhook-events/:id/resolve: what was done about it.
export const resolveWebhookEventBodySchema = z.strictObject({ note: reasonSchema });
export type ResolveWebhookEventBody = z.infer<typeof resolveWebhookEventBodySchema>;
