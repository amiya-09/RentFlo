import type { Prisma } from '../../generated/prisma/client.js';
import { newRandomToken, sha256Hex } from './tokens.js';

// The one-time links that prove somebody can read an address: password reset and email change.
// They work as invites do (inviteTokens.ts): 256 random bits, only the SHA-256 stored, claimed by
// one conditional UPDATE. The worker makes the token at the moment it sends the email, so the
// raw one exists only in its memory and in the inbox.

export type AccountTokenType = 'PASSWORD_RESET' | 'EMAIL_CHANGE';

export const ACCOUNT_TOKEN_TTL_SECONDS: Record<AccountTokenType, number> = {
  PASSWORD_RESET: 60 * 60,
  EMAIL_CHANGE: 24 * 60 * 60, // the tenant may not look before the evening
};

function live(type: AccountTokenType, now: Date) {
  return { type, usedAt: null, expiresAt: { gt: now } } satisfies Prisma.AuthTokenWhereInput;
}

// Earlier links of the same kind stay usable until one of them is used: when a reply from the
// email provider is lost, the email is sent again with a new link, and both may arrive.
export async function issueAccountToken(
  tx: Prisma.TransactionClient,
  token:
    | { type: 'PASSWORD_RESET'; userId: string }
    | { type: 'EMAIL_CHANGE'; userId: string; newEmail: string },
  now: Date,
): Promise<string> {
  const rawToken = newRandomToken();
  const expiresAt = new Date(now.getTime() + ACCOUNT_TOKEN_TTL_SECONDS[token.type] * 1000);
  await tx.authToken.create({ data: { ...token, tokenHash: sha256Hex(rawToken), expiresAt } });
  return rawToken;
}

// Whose link this is, if it still works. Not a guarantee, only a cheap check before expensive
// work: claimAccountToken decides.
export async function findAccountToken(
  db: Prisma.TransactionClient,
  type: AccountTokenType,
  tokenHash: string,
  now: Date,
): Promise<{ userId: string; newEmail: string | null } | null> {
  return db.authToken.findFirst({
    where: { tokenHash, ...live(type, now) },
    select: { userId: true, newEmail: true },
  });
}

// Marks it used, if it still works. Of two requests with the same link, the second waits for the
// first, then matches nothing.
export async function claimAccountToken(
  tx: Prisma.TransactionClient,
  type: AccountTokenType,
  tokenHash: string,
  now: Date,
): Promise<boolean> {
  const { count } = await tx.authToken.updateMany({
    where: { tokenHash, ...live(type, now) },
    data: { usedAt: now },
  });
  return count === 1;
}

// Ends every link of these kinds this person could still use.
export async function expireAccountTokens(
  tx: Prisma.TransactionClient,
  userId: string,
  types: AccountTokenType[],
  now: Date,
): Promise<number> {
  const { count } = await tx.authToken.updateMany({
    where: { userId, type: { in: types }, usedAt: null, expiresAt: { gt: now } },
    data: { expiresAt: now },
  });
  return count;
}
