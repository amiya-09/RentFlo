import { RateLimitedError } from '../../lib/AppError.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';

// Starting a payment: 10 per tenant per 15 minutes (ARCHITECTURE §5 "Rate limiting"). Each one
// calls Razorpay and most create an order there, so a stuck button or a script would fill our
// account with orders. Per tenant, not per IP: a family on one Wi-Fi may each pay their share.
export const CHECKOUT_LIMIT = 10;
export const CHECKOUT_WINDOW_SECONDS = 15 * 60;

const limiter = createFixedWindowLimiter(redis, {
  prefix: 'payments:rl:checkout',
  limit: CHECKOUT_LIMIT,
  windowSeconds: CHECKOUT_WINDOW_SECONDS,
});

// Called right before the first call to Razorpay, not as middleware: an amount that's too high,
// or the "pay anyway?" question, costs nothing and shouldn't use up a tenant's tries.
export async function checkCheckoutLimit(tenantId: string): Promise<void> {
  const result = await limiter.hit(tenantId);
  if (!result.allowed) {
    throw new RateLimitedError(
      result.retryAfterSeconds,
      'You have started too many payments. Please try again in a few minutes.',
    );
  }
}
