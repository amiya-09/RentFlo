import type { RequestHandler } from 'express';
import { AppError } from '../lib/AppError.js';

// CSRF defence for cookie-authenticated routes (ARCHITECTURE.md §5 "Refresh cookie").
// The refresh cookie is SameSite=Strict, so browsers already refuse to send it on
// cross-site requests. This is a second, independent check: browsers always add an
// Origin header to cross-site POSTs, and a page can't fake it.
//
// Safe methods are skipped: they must not change state, so forging one gains nothing.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// A factory, so tests can pass their own allow-list. The app passes env.CORS_ORIGIN.
export function requireTrustedOrigin(allowedOrigins: readonly string[]): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }

    const origin = req.get('origin');
    // No Origin at all means the caller isn't a browser making a cross-site POST
    // (it's curl, a server, a test), so there is no victim's cookie to abuse.
    // "null" (sandboxed iframes, some redirects) is present but not in the list,
    // so it's rejected.
    if (origin !== undefined && !allowedOrigins.includes(origin)) {
      throw new AppError(403, 'Request origin is not allowed', 'UNTRUSTED_ORIGIN');
    }
    next();
  };
}
