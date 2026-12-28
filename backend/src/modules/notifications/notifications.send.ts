import type { NotificationLog } from '../../../generated/prisma/client.js';
import { MailError } from '../../lib/mailError.js';
import { mailer } from '../../lib/mailer.js';
import { prisma } from '../../lib/prisma.js';
import { withTraceId } from '../../lib/requestContext.js';
import { errorMessage } from '../../lib/safeError.js';
import { writeEmail } from './notifications.write.js';

// Sends the emails that are due (ARCHITECTURE §4.3). A plain function; the worker calls it every
// 10 seconds.
//
// Never twice, never lost, as far as that's possible:
// - A row is claimed by moving its nextAttemptAt ten minutes on, in one conditional update, so
//   two workers can't both take it, and no lock is held while the provider answers.
// - Stopped between sending and noting it? The row comes up again in ten minutes, and the
//   provider recognises its idempotency key (the row's id) and sends nothing.
// - Emails with a one-time link are the exception: each try has a new link, so it needs a key of
//   its own, and in that rare case two emails arrive. Both links work until one is used.

const CLAIM_MS = 10 * 60_000;
const MAX_PER_RUN = 200;
const MINUTE = 60_000;
// How long to wait after the 1st, 2nd, … failed try: about 20 hours in all, then FAILED.
export const RETRY_GAPS_MINUTES = [1, 5, 30, 120, 360, 720];
const LINK_TYPES = ['PASSWORD_RESET', 'EMAIL_CHANGE_CONFIRM'];

export interface SendRun {
  sent: number;
  skipped: number;
  retrying: number;
  failed: number;
  stopped: 'QUOTA' | 'RATE_LIMIT' | 'PAUSED' | 'NOT_ALLOWED' | null; // the rest waits
}

// The next due email, now ours for ten minutes, or null when none is due.
async function claimNext(now: Date): Promise<NotificationLog | null> {
  for (;;) {
    const next = await prisma.notificationLog.findFirst({
      where: { status: 'QUEUED', nextAttemptAt: { lte: now } },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    });
    if (next === null) {
      return null;
    }
    // Every claim adds an attempt, so `attempts` says whether somebody else was here since.
    const { count } = await prisma.notificationLog.updateMany({
      where: { id: next.id, status: 'QUEUED', attempts: next.attempts },
      data: { attempts: next.attempts + 1, nextAttemptAt: new Date(now.getTime() + CLAIM_MS) },
    });
    if (count === 1) {
      return { ...next, attempts: next.attempts + 1 };
    }
  }
}

// Resend counts its daily allowance per UTC day.
function tomorrowUtc(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5), // 00:05
  );
}

// Our log and our table never hold a one-time token, even if an error message repeats the link.
function safeMessage(err: unknown): string {
  return errorMessage(err)
    .replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]')
    .slice(0, 500);
}

export async function sendWaitingEmails(now: Date): Promise<SendRun> {
  const run: SendRun = { sent: 0, skipped: 0, retrying: 0, failed: 0, stopped: null };
  for (let i = 0; i < MAX_PER_RUN && run.stopped === null; i += 1) {
    const row = await claimNext(now);
    if (row === null) {
      break;
    }
    // Under the id of whatever queued it, so that request's lines and this email's are found together.
    await withTraceId(row.traceId, () => sendOne(row, now, run));
  }
  if (run.sent + run.skipped + run.retrying + run.failed > 0) {
    console.log('Emails', run);
  }
  return run;
}

async function sendOne(row: NotificationLog, now: Date, run: SendRun): Promise<void> {
  // Only while it's still waiting: a later request may have dropped it in the meantime.
  const finish = (data: Parameters<typeof prisma.notificationLog.updateMany>[0]['data']) =>
    prisma.notificationLog.updateMany({ where: { id: row.id, status: 'QUEUED' }, data });

  try {
    const email = await writeEmail(row, now);
    if ('skip' in email) {
      await finish({ status: 'SKIPPED', error: email.skip });
      run.skipped += 1;
      return;
    }
    const idempotencyKey = LINK_TYPES.includes(row.type) ? `${row.id}-${row.attempts}` : row.id;
    const { providerMessageId } = await mailer.send({ ...email.send, idempotencyKey });
    await finish({
      status: 'SENT',
      sentAt: new Date(),
      toEmail: email.send.to,
      providerMessageId,
      error: null,
    });
    run.sent += 1;
    console.log('Email sent', { id: row.id, type: row.type });
  } catch (err) {
    const error = safeMessage(err);
    const kind = err instanceof MailError ? err.kind : 'UNCLEAR';
    // Ids only: no addresses or names in the log.
    console.error("Couldn't send an email", { id: row.id, type: row.type, kind, error });

    if (kind === 'QUOTA' || kind === 'RATE_LIMIT' || kind === 'PAUSED') {
      // Not this email's fault, so the try doesn't count, and the others wait as well.
      const wait = err instanceof MailError ? (err.retryAfterSeconds ?? 60) * 1000 : MINUTE;
      const until = kind === 'QUOTA' ? tomorrowUtc(now) : new Date(now.getTime() + wait);
      await finish({ attempts: { decrement: 1 }, error });
      await prisma.notificationLog.updateMany({
        where: { OR: [{ id: row.id }, { nextAttemptAt: { lt: until } }], status: 'QUEUED' },
        data: { nextAttemptAt: until },
      });
      run.retrying += 1;
      run.stopped = kind;
      return;
    }
    const gap = RETRY_GAPS_MINUTES[row.attempts - 1];
    if (kind === 'REFUSED' || gap === undefined) {
      await finish({ status: 'FAILED', error });
      run.failed += 1;
      return;
    }
    await finish({ nextAttemptAt: new Date(now.getTime() + gap * MINUTE), error });
    run.retrying += 1;
    if (kind === 'NOT_ALLOWED') {
      run.stopped = kind; // a wrong key: every other email would fail the same way
    }
  }
}
