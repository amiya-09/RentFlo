import type { RequestHandler } from 'express';
import { RateLimitedError } from '../lib/AppError.js';
import { createFixedWindowLimiter } from '../lib/rateLimiter.js';
import { redis } from '../lib/redis.js';
import { errorMessage } from '../lib/safeError.js';
import { getAuth } from './requireAuth.js';

// How often one person may ask for the things that cost a lot (piece 82): a PDF keeps the one
// thread of the API busy, a report reads a year, and checks and uploads use up an outside
// service's allowance. Far above what anybody does by hand; they stop a script, or a page that
// asks in a loop. Use after requireAuth.
//
// When Redis doesn't answer, the request goes ahead. These limits protect speed, not a secret or
// money: the login limits and the checkout limit do, and those refuse instead.

const MINUTE = 60;
const HOUR = 60 * MINUTE;

interface Limit {
  limit: number;
  windowSeconds: number;
  what: string; // completes "You've …"
}

function limitPerUser(name: string, { limit, windowSeconds, what }: Limit): RequestHandler {
  const limiter = createFixedWindowLimiter(redis, {
    prefix: `user:rl:${name}`,
    limit,
    windowSeconds,
  });
  return async (req, _res, next) => {
    const { userId } = getAuth(req);
    let refusedFor: number | null = null;
    try {
      const result = await limiter.hit(userId);
      refusedFor = result.allowed ? null : result.retryAfterSeconds;
    } catch (err) {
      console.error(`Went ahead without the ${name} limit:`, errorMessage(err));
    }
    if (refusedFor !== null) {
      throw new RateLimitedError(refusedFor, `You've ${what}. Please try again later.`);
    }
    next();
  };
}

// Invoices, receipts and agreements together: they cost the same.
export const PDF_LIMIT = 30;
export const limitPdfs = limitPerUser('pdf', {
  limit: PDF_LIMIT,
  windowSeconds: MINUTE,
  what: 'opened a lot of PDFs',
});

// Every report, as JSON, PDF or Excel.
export const REPORT_LIMIT = 10;
export const limitReports = limitPerUser('report', {
  limit: REPORT_LIMIT,
  windowSeconds: MINUTE,
  what: 'made a lot of reports',
});

// "Check with Razorpay", for payments and refunds together.
export const GATEWAY_CHECK_LIMIT = 30;
export const limitGatewayChecks = limitPerUser('gateway-check', {
  limit: GATEWAY_CHECK_LIMIT,
  windowSeconds: 5 * MINUTE,
  what: 'checked with Razorpay many times',
});

// Saving an uploaded file, for which Cloudinary is asked about it. Their free plan answers 500
// such questions an hour.
export const TENANT_UPLOAD_LIMIT = 20;
export const limitTenantUploads = limitPerUser('upload', {
  limit: TENANT_UPLOAD_LIMIT,
  windowSeconds: HOUR,
  what: 'added a lot of files',
});
export const OWNER_UPLOAD_LIMIT = 100;
export const limitOwnerUploads = limitPerUser('upload', {
  limit: OWNER_UPLOAD_LIMIT,
  windowSeconds: HOUR,
  what: 'added a lot of files',
});
