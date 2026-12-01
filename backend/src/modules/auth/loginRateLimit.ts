import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../lib/AppError.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';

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

// Node reports an IPv4 client on a dual-stack socket as "::ffff:1.2.3.4". Strip that so
// one client always has one counter, however it connected.
// Known gap: IPv6 addresses are counted one by one, not per /64 network (ARCHITECTURE §6).
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : undefined;
  return mapped && isIPv4(mapped) ? mapped : ip;
}

// Hashed so a Redis dump doesn't list who has been trying to log in. The email is
// already trimmed and lowercased by Zod, so every spelling shares one counter.
function emailKey(email: string): string {
  return createHash('sha256').update(email).digest('hex');
}

// Route middleware for POST /login. Runs before the body is even validated, so junk
// requests count too. req.ip honours the app's 'trust proxy' setting (TRUST_PROXY).
export const loginIpLimit: RequestHandler = async (req, _res, next) => {
  const result = await ipLimiter.hit(normalizeIp(req.ip));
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
