import type { NotificationType } from '../../generated/prisma/enums.js';
import { prisma } from '../lib/prisma.js';
import { sendWaitingEmails } from '../modules/notifications/notifications.send.js';
import { fakeMailer } from './fakeMailer.js';

// Reading the email queue, for the tests of everything that writes to it.

export function emailRows(type?: NotificationType) {
  return prisma.notificationLog.findMany({
    where: type === undefined ? {} : { type },
    orderBy: { id: 'asc' },
    include: { user: { select: { email: true } } },
  });
}

export async function queuedFor(type: NotificationType): Promise<string[]> {
  return (await emailRows(type)).map((row) => row.user.email).sort();
}

// Sends everything that is due and returns what went out.
export async function sendDue(now = new Date()) {
  fakeMailer.reset();
  const run = await sendWaitingEmails(now);
  return { run, messages: [...fakeMailer.messages] };
}

// The raw one-time token in the last email the worker sent.
export function tokenInLastEmail(path: 'reset-password' | 'confirm-email'): string {
  const text = fakeMailer.messages.at(-1)?.text ?? '';
  const token = new RegExp(`/${path}#token=([A-Za-z0-9_-]{43})`).exec(text)?.[1];
  if (token === undefined) throw new Error(`No ${path} link was sent: ${text}`);
  return token;
}
