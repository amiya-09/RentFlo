import { AppError, notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { expireLiveInvites } from '../../lib/inviteTokens.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import { sessionStore } from '../auth/session.store.js';
import { getTenant, tenantArchivedError, type TenantDetail } from './tenants.service.js';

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

    const now = new Date();
    await tx.user.update({ where: { id: locked.userId }, data: { loginEnabled: false } });
    // Any unopened envelope stops working too (ARCHITECTURE §6).
    const expiredInvites = await expireLiveInvites(tx, locked.userId, now);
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

  // After the commit. If Redis fails here, the ban still holds (see the top), so this is
  // a 200 that says so, not a 500 the Owner would retry into "already disabled".
  let sessionsRevoked = true;
  try {
    await sessionStore.revokeAllSessions(userId);
  } catch (err) {
    sessionsRevoked = false;
    console.error('Revoking sessions after disabling login failed', {
      tenantId,
      error: safeErrorMessage(err),
    });
  }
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
