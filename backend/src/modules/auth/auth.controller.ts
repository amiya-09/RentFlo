import type { Request, Response } from 'express';
import { AppError } from '../../lib/AppError.js';
import { clientIp } from '../../lib/clientIp.js';
import { ACCESS_TOKEN_TTL_SECONDS } from '../../lib/jwt.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { acceptInviteBodySchema, loginBodySchema } from './auth.schemas.js';
import { getCurrentUser, login, logout, logoutAll, refresh } from './auth.service.js';
import { acceptInvite } from './invite.service.js';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refreshCookie.js';

// Responses carrying tokens or account details must not be stored by browsers or proxies.
function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

export async function loginHandler(req: Request, res: Response): Promise<void> {
  // parse() throws a ZodError on bad input, which errorHandler turns into a 400.
  const body = loginBodySchema.parse(req.body);
  // The cookie this browser already has, so login can end that session (re-login revoke).
  const { accessToken, refreshToken, user } = await login(
    body,
    clientIp(req),
    readRefreshCookie(req),
  );

  setRefreshCookie(res, refreshToken);
  noStore(res);
  res.status(200).json({ accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user });
}

// Public: the one-time token is the credential. On success the tenant is logged in, with
// exactly the same response, cookie and headers as login.
export async function acceptInviteHandler(req: Request, res: Response): Promise<void> {
  const body = acceptInviteBodySchema.parse(req.body); // ZodError → 400
  const { accessToken, refreshToken, user } = await acceptInvite(body, readRefreshCookie(req));

  setRefreshCookie(res, refreshToken);
  noStore(res);
  res.status(200).json({ accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user });
}

// Cookie only, no Bearer: this is how the browser gets an access token in the first place
// (every page load) and after the old one expires.
export async function refreshHandler(req: Request, res: Response): Promise<void> {
  noStore(res);
  const result = await refresh(readRefreshCookie(req));

  switch (result.status) {
    case 'OK':
      setRefreshCookie(res, result.refreshToken);
      res.status(200).json({
        accessToken: result.accessToken,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user: result.user,
      });
      return;
    case 'RACE':
      // Leave the cookie alone: tabs share one cookie jar, and the tab that won the race
      // has just stored the new token there. Clearing it would log that tab out too.
      throw new AppError(
        409,
        'This session was refreshed by another request a moment ago. Retry.',
        'REFRESH_CONFLICT',
      );
    case 'EXPIRED':
      // Headers set before the throw are kept: errorHandler only adds the status and body.
      clearRefreshCookie(res);
      throw new AppError(401, 'Your session has ended. Please log in again.', 'SESSION_EXPIRED');
    default: {
      const unreachable: never = result;
      throw new Error(`Unhandled refresh result: ${JSON.stringify(unreachable)}`);
    }
  }
}

// Cookie only: logging out must work even after the access token has expired.
// 204 for any cookie or none (an unknown or missing cookie already means "logged out").
// If Redis is down, logout() throws first, so the answer is 500 with the cookie kept:
// clearing it while the session is still alive in Redis would orphan that session.
export async function logoutHandler(req: Request, res: Response): Promise<void> {
  await logout(readRefreshCookie(req));
  clearRefreshCookie(res);
  res.status(204).end();
}

// Needs a valid access token (requireAuth): ending every device's session is a bigger
// action than ending this one, so it must come from a logged-in user.
export async function logoutAllHandler(req: Request, res: Response): Promise<void> {
  await logoutAll(getAuth(req), clientIp(req));
  clearRefreshCookie(res);
  res.status(204).end();
}

export async function meHandler(req: Request, res: Response): Promise<void> {
  const { userId } = getAuth(req);
  const user = await getCurrentUser(userId);
  noStore(res);
  res.status(200).json({ user });
}
