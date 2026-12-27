import { RateLimitedError } from '../../lib/AppError.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';

// A signature lets a tenant put one file into our storage, saved here or not, and the free plan
// has a fixed amount of room.
export const UPLOAD_LIMIT = 20; // per tenant and hour

const limiter = createFixedWindowLimiter(redis, {
  prefix: 'documents:rl:upload',
  limit: UPLOAD_LIMIT,
  windowSeconds: 60 * 60,
});

export async function checkUploadLimit(tenantId: string): Promise<void> {
  const result = await limiter.hit(tenantId);
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
}
