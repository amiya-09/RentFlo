import type { Prisma, Tenant, User } from '../../../generated/prisma/client.js';
import { env } from '../../config/env.js';
import { AppError, RateLimitedError } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { mailer } from '../../lib/mailer.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { newRandomToken, sha256Hex } from '../../lib/tokens.js';
import type { CreateTenantBody } from './tenants.schemas.js';

// Tenants and their invites (ARCHITECTURE.md §5 "Tenants and invites").
// Hotel terms: creating a tenant books a guest in advance; the invite is a sealed envelope
// with a one-time code they use to set their password (accepting it is piece 7).

export const INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const INVITE_RESEND_LIMIT = 5;
export const INVITE_RESEND_WINDOW_SECONDS = 60 * 60;

// Re-sends per tenant. Only the Owner can call this, so it isn't about attackers guessing;
// it stops a stuck button or a hijacked Owner session from flooding a tenant's inbox.
const resendLimiter = createFixedWindowLimiter(redis, {
  prefix: 'tenants:rl:invite',
  limit: INVITE_RESEND_LIMIT,
  windowSeconds: INVITE_RESEND_WINDOW_SECONDS,
});

// What the API returns for a tenant: name, email and phone live on User.
export interface TenantView {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  loginEnabled: boolean;
  hasPassword: boolean; // false = invite not accepted yet. The hash itself never leaves.
  archivedAt: Date | null;
  createdAt: Date;
}

export interface InviteView {
  expiresAt: Date;
  emailSent: boolean;
}

// Explicit copies, like toPublicUser: a new column is never sent by accident.
function toTenantView(tenant: Tenant & { user: User }): TenantView {
  return {
    id: tenant.id,
    userId: tenant.userId,
    name: tenant.user.name,
    email: tenant.user.email,
    phone: tenant.user.phone,
    loginEnabled: tenant.user.loginEnabled,
    hasPassword: tenant.user.passwordHash !== null,
    archivedAt: tenant.archivedAt,
    createdAt: tenant.createdAt,
  };
}

// The token goes in the fragment (#...), which browsers never send to any server: it stays
// out of access logs and Referer headers, and link scanners that prefetch GET URLs can't
// use it up. The accept page (piece 7) reads it from location.hash and POSTs it.
export function inviteLink(rawToken: string): string {
  const url = new URL('/accept-invite', env.APP_URL);
  url.hash = `token=${rawToken}`;
  return url.toString();
}

interface IssuedInvite {
  rawToken: string; // held in memory only until the email is sent
  expiresAt: Date;
}

// Stores only the SHA-256 of a fresh 256-bit token. Must run inside the caller's transaction.
async function issueInvite(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<IssuedInvite> {
  const rawToken = newRandomToken();
  const expiresAt = new Date(now.getTime() + INVITE_TTL_SECONDS * 1000);
  await tx.authToken.create({
    data: { userId, type: 'INVITE', tokenHash: sha256Hex(rawToken), expiresAt },
  });
  return { rawToken, expiresAt };
}

// Called only after the transaction has committed, so no email ever goes out for a tenant
// or token that was rolled back. Returns whether the email went out. On failure it logs
// without the link, even if the provider's error message repeats it.
async function deliverInvite(
  tenant: TenantView,
  invite: IssuedInvite,
): Promise<boolean> {
  try {
    await mailer.sendInvite({
      to: tenant.email,
      name: tenant.name,
      link: inviteLink(invite.rawToken),
      expiresAt: invite.expiresAt,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Invite email failed', {
      tenantId: tenant.id,
      error: message.replaceAll(invite.rawToken, '[redacted]'),
    });
    return false;
  }
}

function inviteNotAllowed(reason: string): AppError {
  return new AppError(409, reason, 'INVITE_NOT_ALLOWED');
}

export function tenantNotFound(): AppError {
  return new AppError(404, 'Tenant not found', 'NOT_FOUND');
}

export async function createTenant(
  body: CreateTenantBody,
  actor: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantView; invite: InviteView | null }> {
  let created: { tenant: TenantView; invite: IssuedInvite | null };
  try {
    // One transaction: user, profile, token and audit row are saved together or not at all.
    created = await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Created from the Tenant side with the User nested, so `user` is always included.
      const tenant = await tx.tenant.create({
        data: {
          user: {
            create: {
              role: 'TENANT',
              email: body.email,
              name: body.name,
              phone: body.phone ?? null,
              passwordHash: null, // set when the invite is accepted (piece 7)
              loginEnabled: true,
            },
          },
        },
        include: { user: true },
      });
      const view = toTenantView(tenant);
      if (!body.sendInvite) {
        return { tenant: view, invite: null };
      }

      const invite = await issueInvite(tx, tenant.userId, now);
      // Audited only when an invite is issued: SPEC rule 8 lists "tenant invite", not
      // "tenant created". Never the token or its hash.
      await recordAudit(tx, {
        actorType: actor.role,
        actorUserId: actor.userId,
        action: 'TENANT_INVITED',
        entityType: 'TENANT',
        entityId: tenant.id,
        after: { email: view.email, expiresAt: invite.expiresAt.toISOString(), replacedInvites: 0 },
        ip,
      });
      return { tenant: view, invite };
    });
  } catch (err) {
    // No "does this email exist?" query first: two requests could both see "no" and both
    // insert. The unique index decides. Postgres makes the second INSERT wait for the
    // first transaction, then fails it, and Prisma reports that as P2002. The Owner's own
    // email hits the same index.
    if (uniqueViolationIndex(err) === 'User_email_key') {
      throw new AppError(409, 'A user with this email already exists', 'EMAIL_TAKEN');
    }
    throw err;
  }

  if (!created.invite) {
    return { tenant: created.tenant, invite: null };
  }
  // The tenant exists even if the email fails: answer 201 with emailSent false, so the
  // Owner re-sends instead of creating again (which would be a 409).
  const emailSent = await deliverInvite(created.tenant, created.invite);
  return { tenant: created.tenant, invite: { expiresAt: created.invite.expiresAt, emailSent } };
}

export async function resendInvite(
  tenantId: string,
  actor: AccessTokenClaims,
  ip: string,
): Promise<InviteView> {
  const limit = await resendLimiter.hit(tenantId);
  if (!limit.allowed) {
    throw new RateLimitedError(limit.retryAfterSeconds);
  }

  const { tenant, invite } = await prisma.$transaction(async (tx) => {
    // Lock this tenant's row until commit. A second re-send (or, later, an archive or a
    // disable) for the same tenant waits here, then sees this one's result, so exactly one
    // invite is live afterwards. Convention: tenant state changes lock the Tenant row first.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;
    if (locked.length === 0) {
      throw tenantNotFound();
    }
    const row = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      include: { user: true },
    });
    if (row.archivedAt) {
      throw inviteNotAllowed('This tenant is archived. Unarchive them before sending an invite.');
    }
    if (!row.user.loginEnabled) {
      throw inviteNotAllowed('Login is disabled for this tenant. Enable it before sending an invite.');
    }
    if (row.user.passwordHash !== null) {
      throw inviteNotAllowed('This tenant has already accepted an invite and set a password.');
    }

    // Read the clock after taking the lock, so a re-send that waited sees the earlier
    // token as live and expires it.
    const now = new Date();
    // Expire, don't delete: the rows stay as history. Only live tokens are touched;
    // used and already-expired ones are left as they are.
    const replaced = await tx.authToken.updateMany({
      where: { userId: row.userId, type: 'INVITE', usedAt: null, expiresAt: { gt: now } },
      data: { expiresAt: now },
    });
    const issued = await issueInvite(tx, row.userId, now);
    await recordAudit(tx, {
      actorType: actor.role,
      actorUserId: actor.userId,
      action: 'TENANT_INVITED',
      entityType: 'TENANT',
      entityId: row.id,
      after: {
        email: row.user.email,
        expiresAt: issued.expiresAt.toISOString(),
        replacedInvites: replaced.count,
      },
      ip,
    });
    return { tenant: toTenantView(row), invite: issued };
  });

  // Sending is the whole point of this request, so a failure is an error (502). The new
  // token exists, and retrying simply replaces it.
  if (!(await deliverInvite(tenant, invite))) {
    throw new AppError(
      502,
      'The invite was saved but the email could not be sent. Please try again.',
      'EMAIL_SEND_FAILED',
    );
  }
  return { expiresAt: invite.expiresAt, emailSent: true };
}
