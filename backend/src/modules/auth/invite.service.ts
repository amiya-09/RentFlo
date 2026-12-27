import { AppError } from '../../lib/AppError.js';
import { refuseBreachedPassword } from '../../lib/breachedPassword.js';
import { claimInvite, expireLiveInvites, findLiveInvite } from '../../lib/inviteTokens.js';
import { hashPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantByUserId } from '../../lib/tenantLocks.js';
import { sha256Hex } from '../../lib/tokens.js';
import type { AcceptInviteBody } from './auth.schemas.js';
import { loginDisabled, startSession, type LoginResult } from './auth.service.js';

// Accepting an invite (ARCHITECTURE.md §5 "Accepting an invite").
// Hotel terms: the guest opens the sealed envelope, shows the one-time code at the desk,
// chooses their own key (the password) and walks in with a key card.

// One answer for unknown, malformed, expired, used, replaced, non-tenant and already-active
// tokens. The endpoint is public: telling them apart would tell whoever holds a link whether
// the account is active or a newer invite exists, and the fix is the same for all of them.
function invalidInvite(): AppError {
  return new AppError(
    400,
    'This invite link is invalid or has expired. Ask the owner to send a new one.',
    'INVALID_INVITE',
  );
}

export async function acceptInvite(
  { token, password }: AcceptInviteBody,
  currentRefreshToken?: string,
): Promise<LoginResult> {
  const tokenHash = sha256Hex(token);

  // 1. Cheap pre-check, no locks: junk, expired, used and replaced tokens stop here, before
  //    any scrypt work. Only an optimisation; the claim below is the real gate.
  const live = await findLiveInvite(prisma, tokenHash, new Date());
  if (!live) {
    throw invalidInvite();
  }

  // 2. Not a password from a known breach. After the check above, so only somebody holding a
  //    working link can make us ask, and the link still works for another try.
  await refuseBreachedPassword(password, 'password');

  //    scrypt (~100 ms) before the transaction, so no locks or pooled connection are held
  //    while it runs. If it fails, nothing has been claimed and the link still works.
  const passwordHash = await hashPassword(password);

  // 3. One transaction. Any throw rolls everything back, including the claim.
  const user = await prisma.$transaction(async (tx) => {
    // Lock the Tenant row first: the lock-order rule every tenant change follows (re-send
    // does the same, then touches token rows). Claiming the token row first and then
    // waiting for the tenant could deadlock with a re-send holding them the other way round.
    // No row: the token's user isn't a tenant (e.g. the Owner).
    if (!(await lockTenantByUserId(tx, live.userId))) {
      throw invalidInvite();
    }

    // The clock is read after the lock, so a re-send we waited for has already expired
    // this token and the claim sees it.
    const now = new Date();
    if (!(await claimInvite(tx, tokenHash, now))) {
      throw invalidInvite(); // used, expired or replaced since the pre-check
    }

    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { userId: live.userId },
      include: { user: true },
    });
    if (tenant.user.role !== 'TENANT' || tenant.user.passwordHash !== null) {
      throw invalidInvite();
    }
    // The token is proven valid and live by now, so saying "disabled" reveals nothing to a
    // stranger (same rule as login). Thrown inside the transaction, so the claim is undone
    // and the same link works if the Owner re-enables the tenant.
    if (tenant.archivedAt !== null || !tenant.user.loginEnabled) {
      throw loginDisabled();
    }

    await tx.user.update({ where: { id: tenant.userId }, data: { passwordHash } });
    // Any other envelope still in the post is void now. The claimed one is already used.
    await expireLiveInvites(tx, tenant.userId, now);
    return tenant.user;
  });

  // 4. After commit, log in exactly as login does. If Redis fails here the answer is 500,
  //    but the password is set: the tenant logs in on the login page (ARCHITECTURE §6).
  return startSession(user, currentRefreshToken);
}
