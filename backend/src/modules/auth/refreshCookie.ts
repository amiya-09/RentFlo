import type { CookieOptions, Request, Response } from 'express';
import { env } from '../../config/env.js';
import { SESSION_TTL_SECONDS } from './session.store.js';

// The refresh token travels in this cookie and nowhere else (ARCHITECTURE.md §5).
export const REFRESH_COOKIE_NAME = 'rf_rt';
// The browser sends the cookie only to URLs under this path, so it never rides along on
// normal API calls. Must match where app.ts mounts the auth router.
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

// Shared by set and clear: a browser deletes a cookie only when the name, path and
// domain all match the one it stored, so clearing with different options does nothing.
const baseOptions: CookieOptions = {
  httpOnly: true, // page JavaScript can't read it, so an XSS bug can't steal it
  sameSite: 'strict', // never sent on requests started by another site
  // HTTPS only in production. Local dev runs on plain http://localhost.
  secure: env.NODE_ENV === 'production',
  path: REFRESH_COOKIE_PATH,
};

export function setRefreshCookie(res: Response, token: string): void {
  // Same lifetime as the Redis session; every refresh sets the cookie again, so both slide.
  res.cookie(REFRESH_COOKIE_NAME, token, { ...baseOptions, maxAge: SESSION_TTL_SECONDS * 1000 });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, baseOptions);
}

// cookie-parser (mounted on the auth router) fills req.cookies. Its types say
// `Record<string, any>`: an object with string keys whose values can be anything.
// `any` would switch off type checking for whatever we do with the value, so we read it
// as `unknown` and accept only a non-empty string. (It really can be something else:
// cookie-parser turns a value starting with "j:" into parsed JSON.)
export function readRefreshCookie(req: Request): string | undefined {
  const cookies: Record<string, unknown> = req.cookies ?? {};
  const value = cookies[REFRESH_COOKIE_NAME];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
