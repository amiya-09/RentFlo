import { beforeEach, expect, it, vi } from 'vitest';
import { queueEmails } from '../../lib/emailQueue.js';
import { MailError } from '../../lib/mailError.js';
import { prisma } from '../../lib/prisma.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { portalWorld } from '../../test/portalHelpers.js';
import { sendWaitingEmails } from './notifications.send.js';

// Resend's circuit breaker is open (piece 81): the run stops, no email loses a try over it, and
// they go out by themselves once it's over.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

beforeEach(() => {
  fakeMailer.reset();
  for (const level of ['log', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

it('waits as long as it was told, with every try still left', async () => {
  const world = await portalWorld();
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
  for (const n of [1, 2, 3]) {
    const invoiceId = await addInvoice(world.home, n);
    const dedupeKey = `test-${n}`;
    await queueEmails(prisma, [{ userId, type: 'PAYMENT_DUE_TODAY', dedupeKey, invoiceId }]);
  }
  const now = new Date(Date.now() + 1_000);
  const later = (seconds: number) => new Date(now.getTime() + seconds * 1_000);

  fakeMailer.failMessages(new MailError('PAUSED', "Resend isn't answering", 45));
  expect(await sendWaitingEmails(now)).toMatchObject({ sent: 0, failed: 0, stopped: 'PAUSED' });
  expect(fakeMailer.messageAttempts).toHaveLength(1);
  const rows = await prisma.notificationLog.findMany();
  expect(rows.map(({ status, attempts }) => [status, attempts])).toEqual([
    ['QUEUED', 0],
    ['QUEUED', 0],
    ['QUEUED', 0],
  ]);

  expect(await sendWaitingEmails(later(44))).toMatchObject({ sent: 0, stopped: null });
  expect(fakeMailer.messageAttempts).toHaveLength(1);
  expect(await sendWaitingEmails(later(45))).toMatchObject({ sent: 3, stopped: null });
});
