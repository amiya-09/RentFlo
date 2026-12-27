import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../lib/AppError.js';
import { rateLimitIp } from '../../lib/clientIp.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';

// Accepting an invite: 10 attempts per IP per 15 minutes (ARCHITECTURE.md §5 "Rate
// limiting"). Nobody can guess an invite token, but a request with a live one makes us run
// scrypt (~100 ms of CPU, 32 MiB), so someone holding a link could send many at once. A real
// tenant accepts once and maybe retries a couple of times; 10 leaves room for a family on
// one Wi-Fi. Per IP, not per token: a per-token count would protect nothing.
export const ACCEPT_INVITE_WINDOW_SECONDS = 15 * 60;
export const ACCEPT_INVITE_IP_LIMIT = 10;

const limiter = createFixedWindowLimiter(redis, {
  prefix: 'auth:rl:invite:ip',
  limit: ACCEPT_INVITE_IP_LIMIT,
  windowSeconds: ACCEPT_INVITE_WINDOW_SECONDS,
});

// Route middleware: runs before the body is validated, so every request counts.
export const acceptInviteIpLimit: RequestHandler = async (req, _res, next) => {
  const result = await limiter.hit(rateLimitIp(req));
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
  next();
};
