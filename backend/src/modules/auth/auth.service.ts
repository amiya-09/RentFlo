import { randomBytes } from 'node:crypto';
import type { User } from '../../../generated/prisma/client.js';
import { AppError } from '../../lib/AppError.js';
import { signAccessToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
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
const dummyHash = hashPassword(randomBytes(32).toString('base64url'));

// The same error for "no such email", "no password set" and "wrong password".
function invalidCredentials(): AppError {
  return new AppError(401, 'Incorrect email or password', 'INVALID_CREDENTIALS');
}

// Copies only the public fields, whatever the query happened to select.
function toPublicUser(user: PublicUser): PublicUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

export async function login({ email, password }: LoginBody): Promise<LoginResult> {
  // First, before any lookup or password work: 429 once this email has had 10 attempts
  // in the window, even if this one has the right password. Otherwise the limit would
  // stop nothing (an attacker keeps guessing until one is right).
  await checkLoginEmailLimit(email);

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, passwordHash: true, loginEnabled: true },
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
    throw new AppError(403, 'This account has been disabled. Contact the owner.', 'LOGIN_DISABLED');
  }

  // Redis first: if it's down, login fails before anything is written to Postgres.
  const { token: refreshToken } = await sessionStore.createSession(user.id);
  // A real login clears this email's failed attempts. The IP counter is never reset.
  await resetLoginEmailLimit(email);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  const accessToken = await signAccessToken({ userId: user.id, role: user.role });

  return { accessToken, refreshToken, user: toPublicUser(user) };
}

// Reads the user fresh from Postgres instead of trusting the token's claims, so a
// disabled account is shut out at once, not when its access token expires.
export async function getCurrentUser(userId: string): Promise<PublicUser> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, role: true, loginEnabled: true },
  });
  if (!user?.loginEnabled) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  return toPublicUser(user);
}
