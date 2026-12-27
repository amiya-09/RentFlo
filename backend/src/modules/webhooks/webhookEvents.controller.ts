import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  listWebhookEventsQuerySchema,
  resolveWebhookEventBodySchema,
} from './webhookEvents.schemas.js';
import { listWebhookEvents, resolveWebhookEvent } from './webhookEvents.service.js';

// 200 { items, nextCursor }, newest first.
export async function listWebhookEventsHandler(req: Request, res: Response): Promise<void> {
  const query = listWebhookEventsQuerySchema.parse(req.query);
  res.status(200).json(await listWebhookEvents(query));
}

// 200 { event }
export async function resolveWebhookEventHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Webhook event');
  const body = resolveWebhookEventBodySchema.parse(req.body);
  res.status(200).json({ event: await resolveWebhookEvent(id, body, getAuth(req)) });
}
