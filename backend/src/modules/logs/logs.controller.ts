import type { Request, Response } from 'express';
import { listAuditLogs } from './auditLogs.service.js';
import { listAuditLogsQuerySchema, listNotificationLogsQuerySchema } from './logs.schemas.js';
import { listNotificationLogs } from './notificationLogs.service.js';

// 200 { items, nextCursor }, newest first.
export async function listAuditLogsHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listAuditLogs(listAuditLogsQuerySchema.parse(req.query)));
}

// 200 { items, nextCursor }, newest first.
export async function listNotificationLogsHandler(req: Request, res: Response): Promise<void> {
  const query = listNotificationLogsQuerySchema.parse(req.query);
  res.status(200).json(await listNotificationLogs(query));
}
