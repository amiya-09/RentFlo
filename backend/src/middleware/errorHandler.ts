import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import {
  AppError,
  EmailTakenError,
  GatewayBusyError,
  OutcomeUnknownError,
  RateLimitedError,
  ServerBusyError,
  type ErrorDetail,
} from '../lib/AppError.js';
import { isNoAnswer } from '../lib/noAnswer.js';
import { mayHaveSaved } from '../lib/requestContext.js';
import { errorMessage, safeError } from '../lib/safeError.js';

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

// Zod's issues carry extra, check-specific keys (code, minimum, expected, ...). Only the
// path and the message go out, the same shape as AppError's details, so a form renders
// every 400 the same way. Zod types a path entry as any property key; a symbol can't
// appear in a JSON body, but it's turned into a string so the type is honest.
function toErrorDetail(issue: ZodError['issues'][number]): ErrorDetail {
  return {
    path: issue.path.map((key) => (typeof key === 'symbol' ? String(key) : key)),
    message: issue.message,
  };
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: { message: `Route not found: ${req.method} ${req.path}` } });
};

// Our Postgres or Redis didn't answer (piece 79). If this request had already sent anything that
// may have been saved, nobody knows, and the answer must say so. Only otherwise may it say "try
// again".
function ourTrouble(err: unknown): unknown {
  if (!isNoAnswer(err)) {
    return err;
  }
  const answer = mayHaveSaved() ? new OutcomeUnknownError() : new ServerBusyError();
  console.error(`No answer from Postgres or Redis, answered ${answer.code}: ${errorMessage(err)}`);
  return answer;
}

// Express recognises an error handler by its 4 parameters, so `_next` must stay
// even though we don't use it.
export const errorHandler: ErrorRequestHandler = (thrown: unknown, _req, res, _next) => {
  // `unknown`: anything can be thrown in JS, so we narrow it with instanceof.
  const err = ourTrouble(thrown);
  if (err instanceof AppError) {
    if (
      err instanceof RateLimitedError ||
      err instanceof GatewayBusyError ||
      err instanceof ServerBusyError
    ) {
      // Tell the client when to retry, and keep proxies from caching the refusal.
      res.set({ 'Retry-After': String(err.retryAfterSeconds), 'Cache-Control': 'no-store' });
    }
    // When `code` or `details` is undefined, JSON.stringify leaves the key out.
    res.status(err.statusCode).json({
      error: {
        message: err.message,
        code: err.code,
        details: err.details,
        tenant: err instanceof EmailTakenError ? err.tenant : undefined,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res
      .status(400)
      .json({ error: { message: 'Validation failed', details: err.issues.map(toErrorDetail) } });
    return;
  }

  if (isClientHttpError(err)) {
    res.status(err.status).json({ error: { message: err.message } });
    return;
  }

  console.error(safeError(err));
  res.status(500).json({
    error: {
      message:
        env.NODE_ENV === 'production' || !(err instanceof Error)
          ? 'Internal server error'
          : err.message,
    },
  });
};
