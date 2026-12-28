import type { Request, Response } from 'express';
import { AppError } from '../../lib/AppError.js';
import { clientIp } from '../../lib/clientIp.js';
import { ACCESS_TOKEN_TTL_SECONDS } from '../../lib/jwt.js';
import { errorMessage } from '../../lib/safeError.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { confirmEmailChange } from '../tenants/tenantEmail.service.js';
import {
  acceptInviteBodySchema,
  changePasswordBodySchema,
  confirmEmailBodySchema,
  forgotPasswordBodySchema,
  loginBodySchema,
  resetPasswordBodySchema,
} from './auth.schemas.js';
import { getCurrentUser, login, logout, logoutAll, refresh } from './auth.service.js';
import { acceptInvite } from './invite.service.js';
import { changePassword, requestPasswordReset, resetPassword } from './password.service.js';
import { checkForgotEmailLimit } from './passwordRateLimit.js';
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

// ── Forgotten and changed passwords, and a new email address ──

// The same words for every email, known or not.
const FORGOT_ANSWER = {
  message:
    "If this email has an account, we've sent it a link to choose a new password. If you were invited and never chose one, ask your landlord for a new invite.",
};

// Answers first and looks the email up afterwards, so nothing about the answer, its timing
// included, says whether there's an account. If the work then fails, that is only logged: no
// email arrives, and the person asks again.
export async function forgotPasswordHandler(req: Request, res: Response): Promise<void> {
  const { email } = forgotPasswordBodySchema.parse(req.body);
  await checkForgotEmailLimit(email);
  noStore(res);
  // Not even the trace id differs, so this answer stays the same to the letter for every email. The
  // log lines have it all the same.
  res.removeHeader('X-Request-Id');
  res.status(200).json(FORGOT_ANSWER);
  try {
    await requestPasswordReset(email);
  } catch (err) {
    console.error('Password reset request failed', {
      error: errorMessage(err),
    });
  }
}

// 204. They log in with the new password next: every session has ended, this browser's too.
export async function resetPasswordHandler(req: Request, res: Response): Promise<void> {
  const body = resetPasswordBodySchema.parse(req.body);
  await resetPassword(body, clientIp(req));
  clearRefreshCookie(res);
  noStore(res);
  res.status(204).end();
}

// 204. This browser stays logged in (known by its refresh cookie), every other one is out.
export async function changePasswordHandler(req: Request, res: Response): Promise<void> {
  const body = changePasswordBodySchema.parse(req.body);
  await changePassword(body, getAuth(req), readRefreshCookie(req), clientIp(req));
  noStore(res);
  res.status(204).end();
}

// 204. From now on the tenant logs in with the new address.
export async function confirmEmailHandler(req: Request, res: Response): Promise<void> {
  const body = confirmEmailBodySchema.parse(req.body);
  await confirmEmailChange(body, clientIp(req));
  noStore(res);
  res.status(204).end();
}
