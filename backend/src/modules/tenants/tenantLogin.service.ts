import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { tenantArchivedError } from '../../lib/archivalErrors.js';
import { recordAudit } from '../../lib/audit.js';
import { expireAccountTokens } from '../../lib/accountTokens.js';
import { expireLiveInvites } from '../../lib/inviteTokens.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import { sessionStore } from '../auth/session.store.js';
import { getTenant, type TenantDetail } from './tenants.service.js';

// Banning and un-banning a guest at the front desk (ARCHITECTURE §5 "Tenant management").
//
// Postgres is the authority on whether a user may log in (User.loginEnabled); Redis holds
// their sessions. The two can't share a transaction, so the order of steps is what keeps
// a ban effective:
// - Disable commits loginEnabled = false first, then revokes the sessions. Every later
//   refresh re-reads loginEnabled, and login re-checks it after creating its session
//   (auth.service.ts startSession), so nothing can outlive the ban past an access token's
//   15 minutes, even if the revoke itself fails.
// - Enable revokes any sessions left over *before* committing loginEnabled = true, so a
//   session a failed revoke missed can't come back to life.

function loginAlreadyDisabled(): AppError {
  return new AppError(409, "This tenant's login is already disabled.", 'LOGIN_ALREADY_DISABLED');
}

function loginAlreadyEnabled(): AppError {
  return new AppError(409, "This tenant's login is already enabled.", 'LOGIN_ALREADY_ENABLED');
}

// Redis error messages could in principle echo a key (session family ids are long random
// strings). Long token-like runs are masked so the log never carries one; the tenant id
// (a UUID, groups of at most 12 characters) is passed separately.
function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : 'Unknown error';
  return message.replace(/[A-Za-z0-9_-]{20,}/g, '[redacted]');
}

// The in-transaction half of ending a tenant's access, shared by disable-login and tenant
// archive (piece 12): login off, and every unopened invite envelope stops working
// (ARCHITECTURE §6). The caller holds the Tenant lock. `loginDisabled` says whether login
// was on (a conditional update, so a tenant already disabled isn't touched); the invites
// are expired either way. Audit rows are the caller's: each action records its own.
export async function turnOffAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<{ loginDisabled: boolean; expiredInvites: number }> {
  const { count } = await tx.user.updateMany({
    where: { id: userId, loginEnabled: true },
    data: { loginEnabled: false },
  });
  const expiredInvites = await expireLiveInvites(tx, userId, now);
  // Reset and confirm links too. They are refused while login is off anyway, but one must not
  // come back to life if the Owner enables it again within the hour.
  await expireAccountTokens(tx, userId, ['PASSWORD_RESET', 'EMAIL_CHANGE'], now);
  return { loginDisabled: count === 1, expiredInvites };
}

// The after-commit half. If Redis fails here, the ban still holds (see the top), so the
// caller answers 200 with sessionsRevoked: false, not a 500 the Owner would retry into a
// 409. The log line has the tenant id and a redacted error only: no tokens or session ids.
export async function revokeSessionsAfterCommit(
  tenantId: string,
  userId: string,
  action: 'disabling login' | 'archiving',
): Promise<boolean> {
  try {
    await sessionStore.revokeAllSessions(userId);
    return true;
  } catch (err) {
    console.error(`Revoking sessions after ${action} failed`, {
      tenantId,
      error: safeErrorMessage(err),
    });
    return false;
  }
}

export async function disableLogin(
  tenantId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantDetail; sessionsRevoked: boolean }> {
  const userId = await prisma.$transaction(async (tx) => {
    // The Tenant row first: an invite accept or re-send for this tenant waits here (or we
    // wait for it), then sees the result.
    const locked = await lockTenantById(tx, tenantId);
    if (!locked) {
      throw notFound('Tenant');
    }
    const user = await tx.user.findUniqueOrThrow({
      where: { id: locked.userId },
      select: { loginEnabled: true },
    });
    // An archived tenant may still be disabled: a security action is never blocked.
    if (!user.loginEnabled) {
      throw loginAlreadyDisabled();
    }

    const { expiredInvites } = await turnOffAccess(tx, locked.userId, new Date());
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'TENANT_LOGIN_DISABLED',
      entityType: 'TENANT',
      entityId: locked.id,
      before: { loginEnabled: true },
      after: { loginEnabled: false, expiredInvites },
      ip,
    });
    return locked.userId;
  });

  const sessionsRevoked = await revokeSessionsAfterCommit(tenantId, userId, 'disabling login');
  return { tenant: await getTenant(tenantId), sessionsRevoked };
}

// No invite is sent: if the tenant never set a password, the detail's accountStatus says
// so and the Owner uses POST /tenants/:id/invite (one place sends email).
export async function enableLogin(
  tenantId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantDetail }> {
  await prisma.$transaction(async (tx) => {
    const locked = await lockTenantById(tx, tenantId);
    if (!locked) {
      throw notFound('Tenant');
    }
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { archivedAt: true, user: { select: { loginEnabled: true } } },
    });
    // Unarchiving (piece 12) leaves login disabled; enabling is a separate step.
    if (tenant.archivedAt !== null) {
      throw tenantArchivedError();
    }
    if (tenant.user.loginEnabled) {
      throw loginAlreadyEnabled();
    }

    // Clean slate before re-enabling. While disabled nobody can start a session, so this
    // catches only sessions a failed disable-time revoke left behind. If Redis fails, the
    // transaction rolls back and nothing changed: a retry is safe.
    await sessionStore.revokeAllSessions(locked.userId);
    await tx.user.update({ where: { id: locked.userId }, data: { loginEnabled: true } });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'TENANT_LOGIN_ENABLED',
      entityType: 'TENANT',
      entityId: locked.id,
      before: { loginEnabled: false },
      after: { loginEnabled: true },
      ip,
    });
  });
  return { tenant: await getTenant(tenantId) };
}
