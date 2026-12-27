import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../lib/AppError.js';
import { rateLimitIp, rateLimitKeyForIp } from '../../lib/clientIp.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { sha256Hex } from '../../lib/tokens.js';

// Login limits (ARCHITECTURE.md §5 "Rate limiting"), in 15-minute fixed windows. Three counters:
//   address           20   one computer trying many accounts
//   email + address   10   one computer guessing one account's password
//   email            100   many computers guessing one account's password
// Until group E the email's own limit was 10, so anybody who knew the Owner's email could lock
// the Owner out with 10 wrong passwords. Now those only block the address they came from.
export const LOGIN_WINDOW_SECONDS = 15 * 60;
// Every attempt from one address counts, successful or not, and is never reset early:
// otherwise an attacker with one real account could log in to clear the counter.
export const LOGIN_IP_LIMIT = 20;
// Attempts on one email from one address, reset by a successful login.
export const LOGIN_EMAIL_LIMIT = 10;
// Attempts on one email from everywhere, reset by a successful login. An address adds at most 10
// (after that it's refused before this counts), so reaching it takes 10 addresses.
export const LOGIN_EMAIL_TOTAL_LIMIT = 100;

const ipLimiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:login:ip',
  limit: LOGIN_IP_LIMIT,
  windowSeconds: LOGIN_WINDOW_SECONDS,
});

const pairLimiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:login:pair',
  limit: LOGIN_EMAIL_LIMIT,
  windowSeconds: LOGIN_WINDOW_SECONDS,
});

const emailLimiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:login:email',
  limit: LOGIN_EMAIL_TOTAL_LIMIT,
  windowSeconds: LOGIN_WINDOW_SECONDS,
});

// Hashed so a Redis dump doesn't list who has been trying to log in. The email is
// already trimmed and lowercased by Zod, so every spelling shares one counter.
function emailKey(email: string): string {
  return sha256Hex(email);
}

function pairKey(email: string, ip: string): string {
  return `${emailKey(email)}:${rateLimitKeyForIp(ip)}`;
}

// Route middleware for POST /login. Runs before the body is even validated, so junk
// requests count too. One key per address (lib/clientIp.ts, honours TRUST_PROXY).
export const loginIpLimit: RequestHandler = async (req, _res, next) => {
  const result = await ipLimiter.hit(rateLimitIp(req));
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
  next();
};

// Called by the login service after Zod and before any password work. Unknown emails
// are counted exactly like real ones, so a 429 reveals nothing about which exist.
export async function checkLoginEmailLimit(email: string, ip: string): Promise<void> {
  // The pair first: a refused address must not use up the total, or it could still lock
  // everybody out by itself.
  const pair = await pairLimiter.hit(pairKey(email, ip));
  if (!pair.allowed) {
    throw new RateLimitedError(pair.retryAfterSeconds);
  }
  const total = await emailLimiter.hit(emailKey(email));
  if (!total.allowed) {
    throw new RateLimitedError(total.retryAfterSeconds);
  }
}

export async function resetLoginEmailLimit(email: string, ip: string): Promise<void> {
  await Promise.all([pairLimiter.reset(pairKey(email, ip)), emailLimiter.reset(emailKey(email))]);
}
