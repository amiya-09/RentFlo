import type { User } from '../../../generated/prisma/client.js';
import { AppError } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import { signAccessToken, type AccessTokenClaims } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { noteMayHaveSaved } from '../../lib/requestContext.js';
import { newRandomToken } from '../../lib/tokens.js';
import type { LoginBody } from './auth.schemas.js';
import { checkLoginEmailLimit, resetLoginEmailLimit } from './loginRateLimit.js';
import { sessionStore } from './session.store.js';

// Pick<Type, Keys> is a utility type: a new object type with only the listed fields of
// Type. Deriving it from Prisma's generated User means a renamed column breaks the build
// here, and passwordHash can never be part of what we send to the browser.
export type PublicUser = Pick<User, 'id' | 'email' | 'name' | 'role'>;

export interface LoginResult {
  accessToken: string;
  refreshToken: string; // goes into the cookie, never into the JSON body
  user: PublicUser;
}

// A hash of a random password nobody knows, made once when the server starts (~100 ms).
// When the email is unknown, or the account has no password yet, login still runs one
// scrypt check against this, so those cases take as long as a wrong password and response
// times don't reveal which emails have accounts. It's built with hashPassword rather
// than hard-coded, so it always uses the same cost settings as real hashes.
// Kept as a promise: the work starts now, and login awaits it (instantly, once it's done).
const dummyHash = hashPassword(newRandomToken());

// The same error for "no such email", "no password set" and "wrong password".
function invalidCredentials(): AppError {
  return new AppError(401, 'Incorrect email or password', 'INVALID_CREDENTIALS');
}

// Shared by login and accepting an invite, so a disabled account reads the same everywhere.
export function loginDisabled(): AppError {
  return new AppError(403, 'This account has been disabled. Contact the owner.', 'LOGIN_DISABLED');
}

// Copies only the public fields, whatever the query happened to select.
function toPublicUser(user: PublicUser): PublicUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

// `currentRefreshToken` is the rf_rt cookie this browser already had, if any. The `?`
// makes the parameter optional: callers may leave it out, and inside the function its
// type is `string | undefined`.
export async function login(
  { email, password }: LoginBody,
  ip: string,
  currentRefreshToken?: string,
): Promise<LoginResult> {
  // First, before any lookup or password work: 429 once this email has had 10 attempts from
  // this address (or 100 from anywhere) in the window, even if this one has the right
  // password. Otherwise the limit would stop nothing (an attacker keeps guessing until one
  // is right).
  await checkLoginEmailLimit(email, ip);

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      passwordHash: true,
      loginEnabled: true,
    },
  });

  // `!user?.passwordHash` is true both when there's no user and when passwordHash is null
  // (an invited tenant who hasn't set a password). After this block, TypeScript knows
  // `user` exists and `user.passwordHash` is a string.
  if (!user?.passwordHash) {
    await verifyPassword(password, await dummyHash);
    throw invalidCredentials();
  }
  if (!(await verifyPassword(password, user.passwordHash))) {
    throw invalidCredentials();
  }
  // Checked only after the password: someone who doesn't know it can't learn that the
  // account exists and is disabled.
  if (!user.loginEnabled) {
    throw loginDisabled();
  }

  // Only here, after the password and disabled checks, so a typo or a blocked attempt
  // never logs anyone out (startSession revokes this browser's old session).
  const result = await startSession(toPublicUser(user), currentRefreshToken, user.passwordHash);
  // A real login clears this email's failed attempts. The IP counter is never reset.
  await resetLoginEmailLimit(email, ip);
  return result;
}

// Everything after "this person may come in", shared by login and accepting an invite.
// The caller must already have checked the credentials and that the account is enabled.
export async function startSession(
  user: PublicUser,
  currentRefreshToken?: string,
  // The hash the password was checked against. Left out by an invite, which has just set it.
  verifiedHash?: string,
): Promise<LoginResult> {
  // Re-login on a browser that still holds a refresh cookie (ARCHITECTURE.md §5): end that
  // session first, because the new cookie overwrites the old one and nobody could ever use
  // or log out the old session again. It is revoked whoever it belongs to (another user on
  // a shared computer, too). An unknown or expired token is a no-op.
  if (currentRefreshToken) {
    await sessionStore.revokeSession(currentRefreshToken);
  }

  // Redis first: if it's down, this fails before anything is written to Postgres.
  const { token: refreshToken } = await sessionStore.createSession(user.id);
  // Re-check loginEnabled *after* the session exists, in the same statement that records the
  // login. The caller checked it earlier, but the Owner may have disabled the tenant since
  // (piece 11). Disable commits loginEnabled = false, then revokes the user's sessions:
  // - if this UPDATE matches (sees true), it ran before that commit, so our session already
  //   existed when the revoke listed the sessions, and the revoke removes it;
  // - if it matches nothing, we remove our own session and refuse.
  // If the disable is still uncommitted, Postgres makes this UPDATE wait for it, then
  // re-checks the condition. Either way no session outlives the ban.
  //
  // The same for a password changed since we checked it (password.service.ts): a login with the
  // old one must not outlive the reset that was meant to lock somebody out.
  const { count } = await prisma.user.updateMany({
    where: { id: user.id, loginEnabled: true, passwordHash: verifiedHash },
    data: { lastLoginAt: new Date() },
  });
  if (count === 0) {
    await sessionStore.revokeSession(refreshToken);
    throw (await findActiveUser(user.id)) === null ? loginDisabled() : invalidCredentials();
  }
  const accessToken = await signAccessToken({ userId: user.id, role: user.role });

  return { accessToken, refreshToken, user: toPublicUser(user) };
}

// Reads the user fresh from Postgres instead of trusting a token's claims or Redis, so a
// disabled account or a role change takes effect at once. null = missing or disabled.
async function findActiveUser(userId: string): Promise<PublicUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, role: true, loginEnabled: true },
  });
  return user?.loginEnabled ? toPublicUser(user) : null;
}

export async function getCurrentUser(userId: string): Promise<PublicUser> {
  const user = await findActiveUser(userId);
  if (!user) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  return user;
}

// What the controller needs to know; it turns each case into HTTP.
export type RefreshResult =
  | { status: 'OK'; accessToken: string; refreshToken: string; user: PublicUser }
  | { status: 'RACE' } // another tab used this cookie a moment ago; nothing was revoked
  | { status: 'EXPIRED' }; // no usable session: the browser must log in again

export async function refresh(rawToken: string | undefined): Promise<RefreshResult> {
  if (!rawToken) {
    return { status: 'EXPIRED' };
  }

  const rotated = await sessionStore.rotateSession(rawToken);
  switch (rotated.status) {
    case 'RACE':
      return { status: 'RACE' };
    case 'INVALID': // unknown or expired token
    case 'REVOKED': // logged out, or the family expired
    case 'REUSE': // replayed old token: the script has already revoked the family
      return { status: 'EXPIRED' };
    case 'OK': {
      try {
        // Redis says which user; Postgres says whether they may still log in, and their role.
        const user = await findActiveUser(rotated.userId);
        if (!user) {
          // Missing or disabled: end this session now. The new token belongs to the same
          // family, so revoking it removes the whole family.
          await sessionStore.revokeSession(rotated.token);
          return { status: 'EXPIRED' };
        }
        const accessToken = await signAccessToken({ userId: user.id, role: user.role });
        return { status: 'OK', accessToken, refreshToken: rotated.token, user };
      } catch (err) {
        // The browser gets an error and no new cookie, so its old one must go on working.
        sessionStore.undoRotation(rawToken, rotated.token);
        throw err;
      }
    }
    default: {
      // Exhaustiveness check: every case above returns, so `rotated` has type `never`
      // here. If RotateResult ever gains a new status, this assignment stops compiling,
      // instead of the new case slipping through unhandled.
      const unreachable: never = rotated;
      throw new Error(`Unhandled rotate result: ${JSON.stringify(unreachable)}`);
    }
  }
}

// Ends this browser's session. Unknown or already-revoked tokens are fine: the goal
// (no live session for this cookie) is already met.
export async function logout(rawToken: string | undefined): Promise<void> {
  if (rawToken) {
    // Redis may end the session and not get to say so. Pressing "Log out" again is harmless.
    noteMayHaveSaved();
    await sessionStore.revokeSession(rawToken);
  }
}

// Ends every session the user has, on every device, and audits it (SPEC rule 8).
// Postgres and Redis can't share a transaction. The audit row is inserted first, inside a
// Postgres transaction that commits only after the Redis revoke succeeds: if Redis fails,
// the row is rolled back. The one gap left: the revoke succeeds and then the commit itself
// fails, so sessions are gone with no row (rare, and the safe way round).
export async function logoutAll(actor: AccessTokenClaims, ip: string): Promise<void> {
  // `tx` has no type written: TypeScript infers it from what $transaction passes to the
  // callback (contextual typing), so passing it to recordAudit is fully checked.
  await prisma.$transaction(async (tx) => {
    await recordAudit(tx, {
      // Role ('OWNER' | 'TENANT') fits inside ActorType ('OWNER' | 'TENANT' | 'SYSTEM'),
      // so no conversion is needed. If Role gains a value ActorType lacks, this breaks.
      actorType: actor.role,
      actorUserId: actor.userId,
      action: 'LOGOUT_ALL',
      entityType: 'USER',
      entityId: actor.userId,
      ip,
    });
    await sessionStore.revokeAllSessions(actor.userId);
  });
}
