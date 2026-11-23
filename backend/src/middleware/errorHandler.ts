import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import { AppError } from '../lib/AppError.js';

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: { message: `Route not found: ${req.method} ${req.path}` } });
};

// Express recognises an error handler by its 4 parameters, so `_next` must stay
// even though we don't use it.
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  // `err` is `unknown`: anything can be thrown in JS, so we narrow it with instanceof.
  if (err instanceof AppError) {
    // When `code` is undefined, JSON.stringify leaves the key out of the response.
    res.status(err.statusCode).json({ error: { message: err.message, code: err.code } });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({ error: { message: 'Validation failed', details: err.issues } });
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
