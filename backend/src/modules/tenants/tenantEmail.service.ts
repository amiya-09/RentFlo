import type { Prisma } from '../../../generated/prisma/client.js';
import {
  claimAccountToken,
  expireAccountTokens,
  findAccountToken,
} from '../../lib/accountTokens.js';
import { AppError, notFound, RateLimitedError, validationFailed } from '../../lib/AppError.js';
import { recordAudit, type AuditEntry } from '../../lib/audit.js';
import { queueEmails, skipWaitingEmails } from '../../lib/emailQueue.js';
import { expireLiveInvites } from '../../lib/inviteTokens.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { lockAccount, lockTenantById } from '../../lib/tenantLocks.js';
import { sha256Hex } from '../../lib/tokens.js';
import type { ConfirmEmailBody } from '../auth/auth.schemas.js';
import { checkLoginEmailLimit } from '../auth/loginRateLimit.js';
import { wrongPassword } from '../auth/password.service.js';
import { emailTakenError } from './emailTaken.js';
import { getTenant, type TenantDetail } from './tenants.service.js';

// Changing the email a tenant logs in with (ARCHITECTURE §5 "Changing a tenant's email").
//
// A tenant who logs in must confirm the new address first, by a link sent to it: a typing mistake
// would otherwise lock them out. They also type their current password, because the mistyped
// address may be a stranger's: with the link alone, that stranger could take over the login. One who can't log in (no password yet, login disabled, or
// archived) has nothing to lose, so the change happens at once. That also frees an address stuck
// on an archived account, and is the way out for a tenant who forgot their password: the Owner
// turns the login off, changes the email, and turns it back on.

export const EMAIL_CHANGE_LIMIT = 5;

// Per tenant and hour. Only the Owner can call this; it protects the inboxes it writes to.
const limiter = createFixedWindowLimiter(redis, {
  prefix: 'tenants:rl:email',
  limit: EMAIL_CHANGE_LIMIT,
  windowSeconds: 60 * 60,
});

export interface EmailChangeResult {
  tenant: TenantDetail;
  // AWAITING_CONFIRMATION: the tenant keeps logging in with the old address until they use the
  // link sent to the new one. The tenant page shows it as `pendingEmail`.
  result: 'CHANGED' | 'AWAITING_CONFIRMATION';
  // How many invites stopped working, because they went to the old address. Above 0, the screen
  // offers "Send a new invite".
  cancelledInvites: number;
}

type Who = Pick<AuditEntry, 'actorType' | 'actorUserId' | 'ip'>;

interface Account {
  tenantId: string;
  userId: string;
  email: string;
}

// The change itself. PRECONDITION: the caller holds the Tenant and User locks. Every link in an
// older email stops working: invites and reset links went to an address that may not be theirs.
async function applyEmailChange(
  tx: Prisma.TransactionClient,
  account: Account,
  newEmail: string,
  who: Who,
  now: Date,
): Promise<number> {
  const { tenantId, userId, email: oldEmail } = account;
  // The unique index decides whether the address is free; the callers turn its refusal into an
  // answer.
  await tx.user.update({ where: { id: userId }, data: { email: newEmail } });
  const cancelledInvites = await expireLiveInvites(tx, userId, now);
  await endPendingLinks(tx, userId, now);
  await expireAccountTokens(tx, userId, ['PASSWORD_RESET'], now);
  await skipWaitingEmails(tx, userId, ['PASSWORD_RESET'], 'The email address was changed.');
  await queueEmails(tx, [
    {
      userId,
      type: 'EMAIL_CHANGED',
      dedupeKey: `USER:${userId}:EMAIL_CHANGED:${crypto.randomUUID()}`,
      toEmail: oldEmail, // says only that this address isn't used any more
    },
  ]);
  await recordAudit(tx, {
    ...who,
    action: 'TENANT_EMAIL_CHANGED',
    entityType: 'TENANT',
    entityId: tenantId,
    before: { email: oldEmail },
    after: { email: newEmail, cancelledInvites },
  });
  return cancelledInvites;
}

// Only the latest request counts: links and emails of earlier ones stop here.
async function endPendingLinks(tx: Prisma.TransactionClient, userId: string, now: Date) {
  await expireAccountTokens(tx, userId, ['EMAIL_CHANGE'], now);
  await skipWaitingEmails(
    tx,
    userId,
    ['EMAIL_CHANGE_CONFIRM'],
    'Replaced by a later email change.',
  );
}

const accountSelect = {
  id: true,
  userId: true,
  archivedAt: true,
  user: { select: { email: true, loginEnabled: true, passwordHash: true } },
} satisfies Prisma.TenantSelect;

// POST /tenants/:id/email
export async function changeTenantEmail(
  tenantId: string,
  newEmail: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<EmailChangeResult> {
  const limit = await limiter.hit(tenantId);
  if (!limit.allowed) {
    throw new RateLimitedError(limit.retryAfterSeconds);
  }
  const who: Who = { actorType: claims.role, actorUserId: claims.userId, ip };

  let changed: Pick<EmailChangeResult, 'result' | 'cancelledInvites'>;
  try {
    changed = await prisma.$transaction(async (tx) => {
      const locked = await lockTenantById(tx, tenantId);
      if (!locked) {
        throw notFound('Tenant');
      }
      await lockAccount(tx, locked.userId);
      const now = new Date();
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: accountSelect,
      });
      const { user, userId } = tenant;
      if (user.email === newEmail) {
        throw validationFailed([
          { path: ['email'], message: 'This is already their email address.' },
        ]);
      }
      const logsIn = tenant.archivedAt === null && user.loginEnabled && user.passwordHash !== null;
      if (!logsIn) {
        const account = { tenantId, userId, email: user.email };
        const cancelledInvites = await applyEmailChange(tx, account, newEmail, who, now);
        return { result: 'CHANGED', cancelledInvites };
      }

      // Refused now rather than when the tenant opens the link, where we couldn't say why. The
      // unique index still decides when they do.
      if ((await tx.user.count({ where: { email: newEmail } })) > 0) {
        throw await emailTakenError(newEmail);
      }
      await endPendingLinks(tx, userId, now);
      await queueEmails(tx, [
        {
          userId,
          type: 'EMAIL_CHANGE_CONFIRM',
          dedupeKey: `USER:${userId}:EMAIL_CHANGE_CONFIRM:${crypto.randomUUID()}`,
          toEmail: newEmail,
        },
      ]);
      await recordAudit(tx, {
        ...who,
        action: 'TENANT_EMAIL_CHANGE_REQUESTED',
        entityType: 'TENANT',
        entityId: tenantId,
        before: { email: user.email },
        after: { email: newEmail },
      });
      return { result: 'AWAITING_CONFIRMATION', cancelledInvites: 0 };
    });
  } catch (err) {
    if (uniqueViolationIndex(err) === 'User_email_key') {
      throw await emailTakenError(newEmail);
    }
    throw err;
  }
  return { tenant: await getTenant(tenantId), ...changed };
}

// One answer for every link that can't be used, also when the address has been taken by another
// account meanwhile: a tenant must never learn that one exists. Trying again, the Owner is told.
function invalidEmailLink(): AppError {
  return new AppError(
    400,
    'This link is invalid or has expired. Ask your landlord to change your email address again.',
    'INVALID_EMAIL_LINK',
  );
}

// POST /auth/email/confirm: the tenant opened the link sent to the new address and typed their
// current password. The link proves who reads the address, the password whose account it is. Their
// sessions carry on: the same person, with the same password.
export async function confirmEmailChange(
  { token, password }: ConfirmEmailBody,
  ip: string,
): Promise<void> {
  const tokenHash = sha256Hex(token);
  const link = await findAccountToken(prisma, 'EMAIL_CHANGE', tokenHash, new Date());
  if (link === null || link.newEmail === null) {
    throw invalidEmailLink();
  }
  const { userId, newEmail } = link;
  const { email, passwordHash } = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, passwordHash: true },
  });
  if (passwordHash === null) {
    throw invalidEmailLink();
  }
  // On the counters of the address they log in with now, before the password is looked at. Whoever
  // holds this link gets no more guesses here than on the login page. The link itself survives a
  // wrong password, so a typing mistake costs nothing.
  await checkLoginEmailLimit(email, ip);
  if (!(await verifyPassword(password, passwordHash))) {
    throw wrongPassword('password');
  }
  try {
    await prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      const now = new Date(); // after the lock: a later request has ended this link by now
      if (!(await claimAccountToken(tx, 'EMAIL_CHANGE', tokenHash, now))) {
        throw invalidEmailLink();
      }
      const tenant = await tx.tenant.findUnique({ where: { userId }, select: accountSelect });
      if (tenant === null || tenant.archivedAt !== null || !tenant.user.loginEnabled) {
        throw invalidEmailLink();
      }
      // Only with the password we checked: a reset may have replaced it while scrypt ran.
      if (tenant.user.passwordHash !== passwordHash) {
        throw wrongPassword('password');
      }
      const account = { tenantId: tenant.id, userId, email: tenant.user.email };
      const who: Who = { actorType: 'TENANT', actorUserId: userId, ip };
      await applyEmailChange(tx, account, newEmail, who, now);
    });
  } catch (err) {
    if (uniqueViolationIndex(err) === 'User_email_key') {
      console.error('Email change: the new address belongs to another account by now', { userId });
      throw invalidEmailLink();
    }
    throw err;
  }
}
