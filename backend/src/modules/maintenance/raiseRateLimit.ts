import { RateLimitedError } from '../../lib/AppError.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';

// Every new request emails the Owner, and the email provider's free plan sends 100 a day.
export const RAISE_LIMIT = 10; // per tenant and hour

const limiter = createFixedWindowLimiter(redis, {
  prefix: 'maintenance:rl:raise',
  limit: RAISE_LIMIT,
  windowSeconds: 60 * 60,
});

export async function checkRaiseLimit(tenantId: string): Promise<void> {
  const result = await limiter.hit(tenantId);
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
}
