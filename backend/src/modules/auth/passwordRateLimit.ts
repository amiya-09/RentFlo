import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../lib/AppError.js';
import { rateLimitIp } from '../../lib/clientIp.js';
import { createFixedWindowLimiter, type FixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { sha256Hex } from '../../lib/tokens.js';

// Limits for the password and email-change routes (ARCHITECTURE.md §5 "Rate limiting").

const HOUR = 60 * 60;
export const FORGOT_IP_LIMIT = 10; // per hour
export const FORGOT_EMAIL_LIMIT = 3; // per hour: nobody's inbox can be filled up
export const LINK_IP_LIMIT = 10; // per 15 minutes: using a reset or confirm link
export const CHANGE_PASSWORD_LIMIT = 10; // per 15 minutes, per user

const forgotIp = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:forgot:ip',
  limit: FORGOT_IP_LIMIT,
  windowSeconds: HOUR,
});
const forgotEmail = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:forgot:email',
  limit: FORGOT_EMAIL_LIMIT,
  windowSeconds: HOUR,
});
const linkIp = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:link:ip',
  limit: LINK_IP_LIMIT,
  windowSeconds: HOUR / 4,
});
const changePassword = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:change-password',
  limit: CHANGE_PASSWORD_LIMIT,
  windowSeconds: HOUR / 4,
});

async function count(limiter: FixedWindowLimiter, key: string): Promise<void> {
  const result = await limiter.hit(key);
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
}

// Route middleware: before the body is validated, so every request counts.
export const forgotIpLimit: RequestHandler = async (req, _res, next) => {
  await count(forgotIp, rateLimitIp(req));
  next();
};

export const linkIpLimit: RequestHandler = async (req, _res, next) => {
  await count(linkIp, rateLimitIp(req));
  next();
};

// Unknown emails count exactly like known ones. Hashed, as for login.
export async function checkForgotEmailLimit(email: string): Promise<void> {
  await count(forgotEmail, sha256Hex(email));
}

// Somebody holding a stolen access token could otherwise guess the password here.
export async function checkChangePasswordLimit(userId: string): Promise<void> {
  await count(changePassword, userId);
}

export async function resetChangePasswordLimit(userId: string): Promise<void> {
  await changePassword.reset(userId);
}
