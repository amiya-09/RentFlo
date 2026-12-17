import { env } from '../../config/env.js';
import { notFound } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import {
  expireLiveInvites,
  hasLiveInvite,
  issueInvite,
  type IssuedInvite,
} from '../../lib/inviteTokens.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { mailer } from '../../lib/mailer.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';

// The one path that invites an existing tenant (ARCHITECTURE §5 "Tenants and invites"):
// the Owner's re-send and lease activation (piece 22) both call inviteTenant. Its own module
// so the leases code can use it without importing the whole tenants service.

// The token goes in the fragment (#...), which browsers never send to any server: it stays
// out of access logs and Referer headers, and link scanners that prefetch GET URLs can't
// use it up. The accept page (piece 7) reads it from location.hash and POSTs it.
export function inviteLink(rawToken: string): string {
  const url = new URL('/accept-invite', env.APP_URL);
  url.hash = `token=${rawToken}`;
  return url.toString();
}

// Who the email goes to. A TenantView fits (it has these fields and more), so createTenant
// passes its view straight in.
export interface InviteRecipient {
  id: string;
  name: string;
  email: string;
}

// Called only after the transaction has committed, so no email ever goes out for a tenant
// or token that was rolled back. Returns whether the email went out. On failure it logs
// without the link, even if the provider's error message repeats it.
export async function deliverInvite(
  tenant: InviteRecipient,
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

// Why no invite was issued. The first three are the tenant's state; ALREADY_INVITED only
// happens when the caller asked to keep a live invite.
export type InviteSkipReason = 'ARCHIVED' | 'LOGIN_DISABLED' | 'HAS_PASSWORD' | 'ALREADY_INVITED';

// A discriminated union on `outcome`: SENT and EMAIL_FAILED both issued a token (so they
// carry its expiry), SKIPPED issued nothing (so it carries the reason instead).
export type InviteOutcome =
  | { outcome: 'SENT'; expiresAt: Date }
  | { outcome: 'EMAIL_FAILED'; expiresAt: Date }
  | { outcome: 'SKIPPED'; reason: InviteSkipReason };

export interface InviteOptions {
  // true (activation): a tenant who already holds a working link keeps it, and gets no new
  // email. false (re-send): the Owner asked for a fresh link, so the old ones are expired.
  keepLiveInvite: boolean;
}

// Issues a fresh invite in its own transaction, then emails it after the commit. 404 if the
// tenant doesn't exist; every other "can't invite" is a SKIPPED outcome for the caller to
// turn into its own answer (re-send: a 409; activation: a line in its response).
export async function inviteTenant(
  tenantId: string,
  actor: AccessTokenClaims,
  ip: string,
  options: InviteOptions,
): Promise<InviteOutcome> {
  const issued = await prisma.$transaction(async (tx) => {
    // Lock this tenant's row until commit. A second invite (or an archive or a disable) for
    // the same tenant waits here, then sees this one's result, so exactly one invite is
    // live afterwards. Convention: tenant state changes lock the Tenant row first.
    if (!(await lockTenantById(tx, tenantId))) {
      throw notFound('Tenant');
    }
    const row = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        id: true,
        archivedAt: true,
        user: {
          select: { id: true, name: true, email: true, loginEnabled: true, passwordHash: true },
        },
      },
    });
    // `as const` keeps 'SKIPPED' as that exact string, not `string`, so the object matches
    // the SKIPPED member of InviteOutcome.
    if (row.archivedAt) {
      return { outcome: 'SKIPPED', reason: 'ARCHIVED' } as const;
    }
    if (!row.user.loginEnabled) {
      return { outcome: 'SKIPPED', reason: 'LOGIN_DISABLED' } as const;
    }
    if (row.user.passwordHash !== null) {
      return { outcome: 'SKIPPED', reason: 'HAS_PASSWORD' } as const;
    }

    // Read the clock after taking the lock, so an invite that waited sees the earlier
    // token as live (and keeps or expires it).
    const now = new Date();
    if (options.keepLiveInvite && (await hasLiveInvite(tx, row.user.id, now))) {
      return { outcome: 'SKIPPED', reason: 'ALREADY_INVITED' } as const;
    }
    // Expire, don't delete: the rows stay as history. Only live tokens are touched;
    // used and already-expired ones are left as they are.
    const replacedInvites = await expireLiveInvites(tx, row.user.id, now);
    const invite = await issueInvite(tx, row.user.id, now);
    await recordAudit(tx, {
      actorType: actor.role,
      actorUserId: actor.userId,
      action: 'TENANT_INVITED',
      entityType: 'TENANT',
      entityId: row.id,
      after: {
        email: row.user.email,
        expiresAt: invite.expiresAt.toISOString(),
        replacedInvites,
      },
      ip,
    });
    const recipient: InviteRecipient = { id: row.id, name: row.user.name, email: row.user.email };
    return { outcome: 'ISSUED', recipient, invite } as const;
  });

  if (issued.outcome === 'SKIPPED') {
    return issued;
  }
  const sent = await deliverInvite(issued.recipient, issued.invite);
  return { outcome: sent ? 'SENT' : 'EMAIL_FAILED', expiresAt: issued.invite.expiresAt };
}
