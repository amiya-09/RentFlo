import { z } from 'zod';
import { AuditAction, AuditEntity } from '../../../generated/prisma/enums.js';
import { dateOnlySchema } from '../../lib/dates.js';
import { pageQuerySchema } from '../../lib/pagination.js';

// GET /audit-logs. Every filter is optional. entityId isn't always a UUID: the settings are "1".
export const listAuditLogsQuerySchema = z
  .strictObject({
    ...pageQuerySchema.shape,
    entityType: z.enum(AuditEntity).optional(),
    entityId: z.string().trim().toLowerCase().min(1).max(36).optional(),
    action: z.enum(AuditAction).optional(),
    from: dateOnlySchema.optional(), // the Owner's days, both included
    to: dateOnlySchema.optional(),
  })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to, {
    path: ['to'],
    message: "The end date can't be before the start date.",
  });
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

// GET /notification-logs: "was the reminder sent?", from a tenant's page or an invoice's.
export const listNotificationLogsQuerySchema = z.strictObject({
  ...pageQuerySchema.shape,
  userId: z.uuid().optional(),
  invoiceId: z.uuid().optional(),
});
export type ListNotificationLogsQuery = z.infer<typeof listNotificationLogsQuerySchema>;
