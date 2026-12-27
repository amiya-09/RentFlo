import {
  claimAccountToken,
  expireAccountTokens,
  findAccountToken,
} from '../../lib/accountTokens.js';
import { AppError, atField, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { refuseBreachedPassword } from '../../lib/breachedPassword.js';
import { queueEmails, skipWaitingEmails } from '../../lib/emailQueue.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { lockAccount } from '../../lib/tenantLocks.js';
import { sha256Hex } from '../../lib/tokens.js';
import type { ChangePasswordBody, ResetPasswordBody } from './auth.schemas.js';
import { loginDisabled } from './auth.service.js';
import { resetLoginEmailLimit } from './loginRateLimit.js';
import { checkChangePasswordLimit, resetChangePasswordLimit } from './passwordRateLimit.js';
import { sessionStore } from './session.store.js';

// Forgotten, reset and changed passwords (ARCHITECTURE §5 "Passwords").
//
// Sessions live in Redis and the password in Postgres, so they can't change in one transaction.
// Both functions below lock the User row, then revoke the sessions, then commit. If Redis is
// down, nothing changes. And no login with the old password slips through: startSession creates
// its session first and then updates this same User row, where the password is still the one it
// checked. So either that update came before our lock, and we revoke its session, or it waits
// for our commit, finds another password and gives up.

// Queues a reset link, if there's an account that can use one. The controller answers BEFORE
// calling this, so the answer and its timing are the same whether the email is known or not.
//
// Nothing for a disabled login, or for a tenant who never set a password: their way in is an
// invite from the Owner, and the page says so to everybody.
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, loginEnabled: true, passwordHash: true },
  });
  if (user === null || !user.loginEnabled || user.passwordHash === null) {
    return;
  }
  await prisma.$transaction(async (tx) => {
    await lockAccount(tx, user.id);
    // One that is still waiting is enough: it goes out with the same link either way.
    const waiting = await tx.notificationLog.count({
      where: { userId: user.id, type: 'PASSWORD_RESET', status: 'QUEUED' },
    });
    if (waiting === 0) {
      const dedupeKey = `USER:${user.id}:PASSWORD_RESET:${crypto.randomUUID()}`;
      await queueEmails(tx, [{ userId: user.id, type: 'PASSWORD_RESET', dedupeKey }]);
    }
  });
}

// One answer for unknown, malformed, expired, used and replaced links.
function invalidResetLink(): AppError {
  return new AppError(
    400,
    'This link is invalid or has expired. Ask for a new one.',
    'INVALID_RESET_LINK',
  );
}

export async function resetPassword(
  { token, password }: ResetPasswordBody,
  ip: string,
): Promise<void> {
  const tokenHash = sha256Hex(token);
  // Junk stops here, before anything expensive. The claim below is the real gate.
  const live = await findAccountToken(prisma, 'PASSWORD_RESET', tokenHash, new Date());
  if (live === null) {
    throw invalidResetLink();
  }
  await refuseBreachedPassword(password, 'password'); // the link still works for another try
  const passwordHash = await hashPassword(password); // ~100 ms, so before any lock
  const { userId } = live;

  const email = await prisma.$transaction(async (tx) => {
    await lockAccount(tx, userId);
    const now = new Date(); // after the lock, so a change we waited for has ended this link
    if (!(await claimAccountToken(tx, 'PASSWORD_RESET', tokenHash, now))) {
      throw invalidResetLink();
    }
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, role: true, loginEnabled: true },
    });
    // Says so only to somebody holding a link that works, as acceptInvite does.
    if (!user.loginEnabled) {
      throw loginDisabled();
    }
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    await endResetLinks(tx, userId, now);
    await recordAudit(tx, {
      actorType: user.role,
      actorUserId: userId,
      action: 'PASSWORD_RESET',
      entityType: 'USER',
      entityId: userId,
      ip,
    });
    await sessionStore.revokeAllSessions(userId);
    return user.email;
  });
  // They may have come here because of too many wrong passwords.
  await resetLoginEmailLimit(email, ip);
}

// 400 and not 401: the app answers a 401 by logging in again. `field` is the form's name for it.
export function wrongPassword(field: 'currentPassword' | 'password'): AppError {
  return atField(new AppError(400, "That isn't your current password.", 'WRONG_PASSWORD'), [field]);
}

export async function changePassword(
  { currentPassword, newPassword }: ChangePasswordBody,
  claims: AccessTokenClaims,
  currentRefreshToken: string | undefined,
  ip: string,
): Promise<void> {
  const { userId } = claims;
  await checkChangePasswordLimit(userId);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true, loginEnabled: true },
  });
  if (user === null || !user.loginEnabled || user.passwordHash === null) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  const oldHash = user.passwordHash;
  if (!(await verifyPassword(currentPassword, oldHash))) {
    throw wrongPassword('currentPassword');
  }
  if (newPassword === currentPassword) {
    throw validationFailed([
      { path: ['newPassword'], message: 'Choose a password different from your current one.' },
    ]);
  }
  await refuseBreachedPassword(newPassword, 'newPassword');
  const passwordHash = await hashPassword(newPassword);

  await prisma.$transaction(async (tx) => {
    await lockAccount(tx, userId);
    const now = new Date();
    // Only from the password we checked: a reset may have replaced it while scrypt ran.
    const { count } = await tx.user.updateMany({
      where: { id: userId, passwordHash: oldHash, loginEnabled: true },
      data: { passwordHash },
    });
    if (count === 0) {
      throw wrongPassword('currentPassword');
    }
    await endResetLinks(tx, userId, now);
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: userId,
      action: 'PASSWORD_CHANGED',
      entityType: 'USER',
      entityId: userId,
      ip,
    });
    await sessionStore.revokeOtherSessions(userId, currentRefreshToken);
  });
  await resetChangePasswordLimit(userId);
}

// Once the password has changed, no older link may change it back.
async function endResetLinks(
  tx: Parameters<typeof expireAccountTokens>[0],
  userId: string,
  now: Date,
): Promise<void> {
  await expireAccountTokens(tx, userId, ['PASSWORD_RESET'], now);
  await skipWaitingEmails(tx, userId, ['PASSWORD_RESET'], 'The password was changed meanwhile.');
}
