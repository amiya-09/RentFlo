import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  listWebhookEventsHandler,
  resolveWebhookEventHandler,
} from './webhookEvents.controller.js';

// Mounted at /api/v1/webhook-events (app.ts), apart from /webhooks: that one is public and
// takes raw bytes, and this one is the Owner's.
export const webhookEventsRouter = Router();

webhookEventsRouter.use(requireAuth, requireRole('OWNER'));

webhookEventsRouter.get('/', listWebhookEventsHandler);
webhookEventsRouter.post('/:id/resolve', resolveWebhookEventHandler);
