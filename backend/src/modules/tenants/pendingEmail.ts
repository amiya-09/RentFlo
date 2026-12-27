import { prisma } from '../../lib/prisma.js';

// An email change the tenant hasn't confirmed yet, for the tenant page.
export interface PendingEmailChange {
  newEmail: string;
  requestedAt: Date;
}

// Waiting to be sent, or sent with a link that still works. Read from those two rather than
// stored on its own, so it's never out of date: once the link expires, nothing is pending.
export async function pendingEmailChange(
  userId: string,
  now: Date,
): Promise<PendingEmailChange | undefined> {
  const waiting = await prisma.notificationLog.findFirst({
    where: { userId, type: 'EMAIL_CHANGE_CONFIRM', status: 'QUEUED' },
    orderBy: { createdAt: 'desc' },
    select: { toEmail: true, createdAt: true },
  });
  if (waiting !== null && waiting.toEmail !== null) {
    return { newEmail: waiting.toEmail, requestedAt: waiting.createdAt };
  }
  const link = await prisma.authToken.findFirst({
    where: { userId, type: 'EMAIL_CHANGE', usedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: 'desc' },
    select: { newEmail: true, createdAt: true },
  });
  return link === null || link.newEmail === null
    ? undefined
    : { newEmail: link.newEmail, requestedAt: link.createdAt };
}
