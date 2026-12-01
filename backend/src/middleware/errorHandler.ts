import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import { AppError, RateLimitedError } from '../lib/AppError.js';

// express.json() (body-parser) rejects client mistakes, like malformed JSON or a body
// over the size limit, with an error carrying a 4xx `status` and `expose: true`
// ("this message is safe to show"). Without this check they'd be reported as 500s.
// A type guard: each `in` check narrows `err`, so by the end TypeScript knows the fields exist.
function isClientHttpError(err: unknown): err is Error & { status: number } {
  return (
    err instanceof Error &&
    'status' in err &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500 &&
    'expose' in err &&
    err.expose === true
  );
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: { message: `Route not found: ${req.method} ${req.path}` } });
};

// Express recognises an error handler by its 4 parameters, so `_next` must stay
// even though we don't use it.
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  // `err` is `unknown`: anything can be thrown in JS, so we narrow it with instanceof.
  if (err instanceof AppError) {
    if (err instanceof RateLimitedError) {
      // Tell the client when to retry, and keep proxies from caching the refusal.
      res.set({ 'Retry-After': String(err.retryAfterSeconds), 'Cache-Control': 'no-store' });
    }
    // When `code` is undefined, JSON.stringify leaves the key out of the response.
    res.status(err.statusCode).json({ error: { message: err.message, code: err.code } });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({ error: { message: 'Validation failed', details: err.issues } });
    return;
  }

  if (isClientHttpError(err)) {
    res.status(err.status).json({ error: { message: err.message } });
    return;
  }

  console.error(err);
  res.status(500).json({
    error: {
      message:
        env.NODE_ENV === 'production' || !(err instanceof Error)
          ? 'Internal server error'
          : err.message,
    },
  });
};
