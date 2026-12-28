import { Prisma } from '../../generated/prisma/client.js';
import type { NotificationType } from '../../generated/prisma/enums.js';
import { currentTraceId } from './requestContext.js';

// The email queue (ARCHITECTURE §4.3): a row in NotificationLog, written in the same transaction
// as the change it's about. So an email exists exactly when the change does: a rolled-back
// payment has no receipt, and a committed one can't lose its receipt because the server stopped
// a moment later. This is the "transactional outbox" pattern. The worker sends the rows
// (modules/notifications/notifications.send.ts).
//
// A row holds ids, not text: the text is written when it's sent, from what is true then.

export interface QueuedEmail {
  userId: string;
  type: NotificationType;
  // Unique: queueing the same email twice does nothing. Names what it's about and for whom.
  dedupeKey: string;
  invoiceId?: string;
  toEmail?: string; // only when it must not go to the account's own address
  data?: Prisma.InputJsonObject; // ids the text needs. Never a token or a password
  notBefore?: Date; // now, if left out
}

// Returns how many were new. ON CONFLICT DO NOTHING: one already there is left as it is.
export async function queueEmails(
  tx: Prisma.TransactionClient,
  emails: QueuedEmail[],
): Promise<number> {
  if (emails.length === 0) {
    return 0;
  }
  const { count } = await tx.notificationLog.createMany({
    data: emails.map(({ notBefore, ...email }) => ({
      ...email,
      nextAttemptAt: notBefore ?? new Date(),
      traceId: currentTraceId(), // of the request or run that caused it
    })),
    skipDuplicates: true,
  });
  return count;
}

// Drops emails still waiting for this person, for example a reset link asked for before their
// address changed.
export async function skipWaitingEmails(
  tx: Prisma.TransactionClient,
  userId: string,
  types: NotificationType[],
  reason: string,
): Promise<number> {
  const { count } = await tx.notificationLog.updateMany({
    where: { userId, type: { in: types }, status: 'QUEUED' },
    data: { status: 'SKIPPED', error: reason },
  });
  return count;
}
