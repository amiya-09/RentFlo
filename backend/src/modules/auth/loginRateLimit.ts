import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../lib/AppError.js';
import { clientIp } from '../../lib/clientIp.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { sha256Hex } from '../../lib/tokens.js';

// Login limits (ARCHITECTURE.md §5 "Rate limiting"). Both use 15-minute fixed windows.
export const LOGIN_WINDOW_SECONDS = 15 * 60;
// Every attempt from one IP counts, successful or not, and is never reset early:
// otherwise an attacker with one real account could log in to clear the counter.
export const LOGIN_IP_LIMIT = 20;
// Attempts on one email, reset by a successful login.
export const LOGIN_EMAIL_LIMIT = 10;

const ipLimiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:login:ip',
  limit: LOGIN_IP_LIMIT,
  windowSeconds: LOGIN_WINDOW_SECONDS,
});

const emailLimiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:login:email',
  limit: LOGIN_EMAIL_LIMIT,
  windowSeconds: LOGIN_WINDOW_SECONDS,
});

// Hashed so a Redis dump doesn't list who has been trying to log in. The email is
// already trimmed and lowercased by Zod, so every spelling shares one counter.
function emailKey(email: string): string {
  return sha256Hex(email);
}

// Route middleware for POST /login. Runs before the body is even validated, so junk
// requests count too. One key per client IP (lib/clientIp.ts, honours TRUST_PROXY).
export const loginIpLimit: RequestHandler = async (req, _res, next) => {
  const result = await ipLimiter.hit(clientIp(req));
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
  next();
};

// Called by the login service after Zod and before any password work. Unknown emails
// are counted exactly like real ones, so a 429 reveals nothing about which exist.
export async function checkLoginEmailLimit(email: string): Promise<void> {
  const result = await emailLimiter.hit(emailKey(email));
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
}

export async function resetLoginEmailLimit(email: string): Promise<void> {
  await emailLimiter.reset(emailKey(email));
}
