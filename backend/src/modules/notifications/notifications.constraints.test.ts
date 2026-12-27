import { beforeEach, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';

// What the database itself refuses for queued emails and email-change links (group E,
// ARCHITECTURE §2.5), checked with direct inserts.

let userId: string;
beforeEach(async () => {
  userId = (await createUser({ email: 'priya@example.com' })).id;
});

it('an email row: sent has a time, failed and skipped say why, tries are never negative', async () => {
  const add = (data: Omit<Prisma.NotificationLogUncheckedCreateInput, 'userId' | 'type'>) =>
    prisma.notificationLog.create({ data: { userId, type: 'ANNOUNCEMENT', ...data } });
  const sentAt = new Date();
  await add({ dedupeKey: 'queued' });
  await add({ dedupeKey: 'retrying', attempts: 2, error: 'no answer' });
  await add({ dedupeKey: 'sent', status: 'SENT', sentAt });
  await add({ dedupeKey: 'failed', status: 'FAILED', error: 'refused' });
  await add({ dedupeKey: 'skipped', status: 'SKIPPED', error: 'paid by then' });
  for (const bad of [
    { status: 'SENT' },
    { status: 'QUEUED', sentAt },
    { status: 'FAILED' },
    { status: 'SKIPPED' },
    { status: 'FAILED', error: 'refused', sentAt },
    { attempts: -1 },
  ] as const) {
    await expect(add({ dedupeKey: 'bad', ...bad })).rejects.toThrow('NotificationLog_state');
  }
});

it('a link has a new email exactly when it confirms one', async () => {
  const add = (data: Pick<Prisma.AuthTokenUncheckedCreateInput, 'type' | 'newEmail'>) =>
    prisma.authToken.create({
      data: { userId, tokenHash: crypto.randomUUID(), expiresAt: new Date(), ...data },
    });
  await add({ type: 'INVITE' });
  await add({ type: 'PASSWORD_RESET' });
  await add({ type: 'EMAIL_CHANGE', newEmail: 'new@example.com' });
  await expect(add({ type: 'EMAIL_CHANGE' })).rejects.toThrow('AuthToken_new_email');
  await expect(add({ type: 'PASSWORD_RESET', newEmail: 'new@example.com' })).rejects.toThrow(
    'AuthToken_new_email',
  );
});
