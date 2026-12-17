import type { Prisma } from '../../generated/prisma/client.js';
import { newRandomToken, sha256Hex } from './tokens.js';

// Invite tokens in AuthToken (ARCHITECTURE.md §5 "Tenants and invites"), shared by the
// tenants module (issue, re-send) and the auth module (accept). Every function takes the
// caller's transaction client, so these steps always run inside a transaction.

export const INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface IssuedInvite {
  rawToken: string; // held in memory only until the email is sent
  expiresAt: Date;
}

// Stores only the SHA-256 of a fresh 256-bit token.
export async function issueInvite(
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

// "This user's invites that could still be used": not used, not expired. One definition,
// so the check below and the expiry can't disagree about what "live" means.
function liveInvitesOf(userId: string, now: Date): Prisma.AuthTokenWhereInput {
  return { userId, type: 'INVITE', usedAt: null, expiresAt: { gt: now } };
}

// Ends every invite of this user that could still be used, by setting its expiry to now.
// Expired, not deleted: the rows stay as history. Used and already-expired tokens are
// left as they are. Returns how many were expired.
export async function expireLiveInvites(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<number> {
  const { count } = await tx.authToken.updateMany({
    where: liveInvitesOf(userId, now),
    data: { expiresAt: now },
  });
  return count;
}

// Whether this user holds an invite that still works. Activation uses it to leave a live
// invite alone rather than replace a link the tenant may be about to open.
export async function hasLiveInvite(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<boolean> {
  return (await tx.authToken.count({ where: liveInvitesOf(userId, now) })) > 0;
}

// Read-only check that a token is a live invite, and whose. Used before any expensive work
// (scrypt) so junk tokens cost one indexed read. Not a guarantee: the token can be used or
// expired a moment later, so claimInvite inside the transaction is the real gate.
// Takes `db` so it can run outside a transaction (the global client fits this type too).
export async function findLiveInvite(
  db: Prisma.TransactionClient,
  tokenHash: string,
  now: Date,
): Promise<{ userId: string } | null> {
  const token = await db.authToken.findUnique({ where: { tokenHash } });
  if (!token || token.type !== 'INVITE' || token.usedAt !== null || token.expiresAt <= now) {
    return null;
  }
  return { userId: token.userId };
}

// Marks the token used if, and only if, it is still a live invite: one conditional UPDATE.
// If two requests race, Postgres makes the second UPDATE wait for the first transaction,
// then re-checks `usedAt IS NULL` against the committed row and matches nothing, so a
// token works exactly once. Returns whether this call claimed it.
export async function claimInvite(
  tx: Prisma.TransactionClient,
  tokenHash: string,
  now: Date,
): Promise<boolean> {
  const { count } = await tx.authToken.updateMany({
    where: { tokenHash, type: 'INVITE', usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  return count === 1;
}
