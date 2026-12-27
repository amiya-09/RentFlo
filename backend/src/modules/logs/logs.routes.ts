import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import { listAuditLogsHandler, listNotificationLogsHandler } from './logs.controller.js';

// Mounted at /api/v1/audit-logs and /api/v1/notification-logs (app.ts). Owner-only, and
// read-only: there is no way to change or delete a log through the API.
export const auditLogsRouter = Router();
auditLogsRouter.use(requireAuth, requireRole('OWNER'));
auditLogsRouter.get('/', listAuditLogsHandler);

export const notificationLogsRouter = Router();
notificationLogsRouter.use(requireAuth, requireRole('OWNER'));
notificationLogsRouter.get('/', listNotificationLogsHandler);
