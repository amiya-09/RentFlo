import type {
  NotificationStatus,
  NotificationType,
  Role,
} from '../../../generated/prisma/enums.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import type { ListNotificationLogsQuery } from './logs.schemas.js';
import { redactText } from './redact.js';

// GET /notification-logs (group H): was the reminder sent, to whom, and if not, why not?

export interface NotificationLogItem {
  id: string;
  type: NotificationType;
  status: NotificationStatus;
  to: { userId: string; name: string; role: Role };
  email: string | null; // the address it went to; null until it's sent
  invoice: { id: string; number: string } | null;
  attempts: number;
  nextAttemptAt: Date | null; // only while it's waiting
  error: string | null; // why it failed or was skipped, or why the last try did
  createdAt: Date;
  sentAt: Date | null;
}

// Newest first. The columns are named one by one: `data` holds what the email is written from,
// and is nobody's business outside the worker.
export async function listNotificationLogs({
  limit,
  cursor,
  ...exact
}: ListNotificationLogsQuery): Promise<Page<NotificationLogItem>> {
  const rows = await prisma.notificationLog.findMany({
    where: { AND: [exact, pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      type: true,
      status: true,
      user: { select: { id: true, name: true, role: true } },
      toEmail: true,
      invoice: { select: { id: true, number: true } },
      attempts: true,
      nextAttemptAt: true,
      error: true,
      createdAt: true,
      sentAt: true,
    },
  });
  const page = toPage(rows, limit);
  return {
    items: page.items.map(({ user, toEmail, nextAttemptAt, error, ...row }) => ({
      ...row,
      to: { userId: user.id, name: user.name, role: user.role },
      email: toEmail,
      nextAttemptAt: row.status === 'QUEUED' ? nextAttemptAt : null,
      error: error === null ? null : redactText(error),
    })),
    nextCursor: page.nextCursor,
  };
}
