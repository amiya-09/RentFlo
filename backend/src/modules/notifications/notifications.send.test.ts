import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailError } from '../../lib/mailError.js';
import { queueEmails } from '../../lib/emailQueue.js';
import { prisma } from '../../lib/prisma.js';
import { sendDue } from '../../test/emailHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { portalWorld } from '../../test/portalHelpers.js';
import { RETRY_GAPS_MINUTES, sendWaitingEmails } from './notifications.send.js';

// The worker's side of the email queue: claiming, retries, limits, skipping, and never twice.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = new Date('2026-12-05T04:00:00Z'); // 09:30 in India
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

beforeEach(() => {
  fakeMailer.reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// `count` reminders for Priya, one per invoice.
async function reminders(count: number) {
  const world = await portalWorld();
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
  const invoices: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    const invoiceId = await addInvoice(world.home, n, { totalPaise: n * 100_000 });
    invoices.push(invoiceId);
    await queueEmails(prisma, [
      { userId, type: 'PAYMENT_DUE_TODAY', dedupeKey: `test-${n}`, invoiceId },
    ]);
  }
  return { ...world, userId, invoices };
}

const row = () => prisma.notificationLog.findFirstOrThrow({ orderBy: { id: 'asc' } });

describe('sending', () => {
  it('sends what is due, once, and notes when and to whom', async () => {
    await reminders(1);
    const { run, messages } = await sendDue();
    expect(run).toMatchObject({ sent: 1, stopped: null });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      to: 'priya@example.com',
      subject: 'Reminder: ₹1,000 is due today (INV-2026-000001)',
      idempotencyKey: (await row()).id,
    });
    expect(messages[0]!.text).toContain('flat 101, Sunrise Apartments');
    expect(await row()).toMatchObject({
      status: 'SENT',
      sentAt: NOW,
      toEmail: 'priya@example.com',
      providerMessageId: 'fake-1',
      attempts: 1,
    });
    expect((await sendDue(later(60))).messages).toEqual([]);
  });

  it('leaves an email alone until its time', async () => {
    await reminders(1);
    await prisma.notificationLog.updateMany({ data: { nextAttemptAt: later(5) } });
    expect((await sendDue(later(4))).messages).toHaveLength(0);
    expect((await sendDue(later(5))).messages).toHaveLength(1);
  });

  it('shows what is owed now, and skips an invoice that has been paid', async () => {
    const { invoices } = await reminders(2);
    await prisma.invoice.update({
      where: { id: invoices[0]! },
      data: { status: 'PAID', paidPaise: 100_000 },
    });
    await prisma.invoice.update({
      where: { id: invoices[1]! },
      data: { status: 'PARTIALLY_PAID', paidPaise: 50_000 },
    });
    const { run, messages } = await sendDue();
    expect(run).toMatchObject({ sent: 1, skipped: 1 });
    expect(messages[0]!.text).toContain('Still to pay: ₹1,500 of ₹2,000');
    expect(await row()).toMatchObject({
      status: 'SKIPPED',
      error: 'Nothing is owed on INV-2026-000001 any more (PAID).',
    });
  });

  it('says "overdue" when a due-today email had to wait a day', async () => {
    await reminders(1);
    const { messages } = await sendDue(later(24 * 60));
    expect(messages[0]!.subject).toContain('is 1 day overdue');
  });
});

describe('when it fails', () => {
  it('waits longer after each try, then gives up', async () => {
    await reminders(1);
    let now = NOW;
    for (const gap of RETRY_GAPS_MINUTES) {
      fakeMailer.failMessages(new MailError('UNCLEAR', 'no answer'));
      expect(await sendWaitingEmails(now)).toMatchObject({ retrying: 1 });
      const next = new Date(now.getTime() + gap * 60_000);
      expect(await row()).toMatchObject({ status: 'QUEUED', nextAttemptAt: next });
      now = next;
    }
    fakeMailer.failMessages(new MailError('UNCLEAR', 'no answer'));
    expect(await sendWaitingEmails(now)).toMatchObject({ failed: 1 });
    expect(await row()).toMatchObject({ status: 'FAILED', error: 'no answer', attempts: 7 });
    // The same key every time, so a try that did get through is recognised.
    expect(new Set(fakeMailer.messageAttempts.map((m) => m.idempotencyKey)).size).toBe(1);
  });

  it('gives up at once on an address the provider refuses, and sends the next one', async () => {
    await reminders(2);
    fakeMailer.failMessages(new MailError('REFUSED', 'invalid address'));
    expect(await sendWaitingEmails(NOW)).toMatchObject({ failed: 1, sent: 1 });
  });

  it('keeps everything for tomorrow when the daily allowance is used up', async () => {
    await reminders(3);
    fakeMailer.failMessages(new MailError('QUOTA', 'daily_quota_exceeded'));
    expect(await sendWaitingEmails(NOW)).toMatchObject({ sent: 0, stopped: 'QUOTA' });
    expect(fakeMailer.messageAttempts).toHaveLength(1);
    const rows = await prisma.notificationLog.findMany();
    for (const waiting of rows) {
      expect(waiting).toMatchObject({
        status: 'QUEUED',
        attempts: 0,
        nextAttemptAt: new Date('2026-12-06T00:05:00Z'),
      });
    }
    expect((await sendDue(new Date('2026-12-06T00:05:00Z'))).messages).toHaveLength(3);
  });

  it('waits as long as a rate limit says, without using up a try', async () => {
    await reminders(2);
    fakeMailer.failMessages(new MailError('RATE_LIMIT', 'slow down', 30));
    expect(await sendWaitingEmails(NOW)).toMatchObject({ stopped: 'RATE_LIMIT' });
    expect((await row()).attempts).toBe(0);
    expect((await sendDue(later(0.5))).messages).toHaveLength(2);
  });

  it('stops the run on a wrong key', async () => {
    await reminders(2);
    fakeMailer.failMessages(new MailError('NOT_ALLOWED', 'bad key'));
    expect(await sendWaitingEmails(NOW)).toMatchObject({ stopped: 'NOT_ALLOWED', retrying: 1 });
    expect(fakeMailer.messageAttempts).toHaveLength(1);
  });

  it('never stores or logs a one-time token an error repeats', async () => {
    await reminders(1);
    const token = 'A'.repeat(43);
    fakeMailer.failMessages(new MailError('UNCLEAR', `bad link #token=${token}`));
    await sendWaitingEmails(NOW);
    expect((await row()).error).toBe('bad link #token=[redacted]');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(token);
  });

  it('comes back to an email whose worker died while sending', async () => {
    await reminders(1);
    await prisma.notificationLog.updateMany({ data: { attempts: 1, nextAttemptAt: later(10) } });
    expect((await sendDue(later(9))).messages).toHaveLength(0);
    expect((await sendDue(later(10))).messages).toHaveLength(1);
  });
});

it('race: three workers at once send each email exactly once', async () => {
  await reminders(12);
  const runs = await Promise.all([1, 2, 3].map(() => sendWaitingEmails(NOW)));
  expect(runs.reduce((sum, run) => sum + run.sent, 0)).toBe(12);
  const keys = fakeMailer.messages.map((message) => message.idempotencyKey);
  expect(keys).toHaveLength(12);
  expect(new Set(keys).size).toBe(12);
});
