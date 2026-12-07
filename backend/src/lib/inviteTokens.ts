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

// Ends every invite of this user that could still be used, by setting its expiry to now.
// Expired, not deleted: the rows stay as history. Used and already-expired tokens are
// left as they are. Returns how many were expired.
export async function expireLiveInvites(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<number> {
  const { count } = await tx.authToken.updateMany({
    where: { userId, type: 'INVITE', usedAt: null, expiresAt: { gt: now } },
    data: { expiresAt: now },
  });
  return count;
}
