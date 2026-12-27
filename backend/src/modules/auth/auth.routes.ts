import cookieParser from 'cookie-parser';
import { Router } from 'express';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTrustedOrigin } from '../../middleware/requireTrustedOrigin.js';
import {
  acceptInviteHandler,
  changePasswordHandler,
  confirmEmailHandler,
  forgotPasswordHandler,
  loginHandler,
  logoutAllHandler,
  logoutHandler,
  meHandler,
  refreshHandler,
  resetPasswordHandler,
} from './auth.controller.js';
import { acceptInviteIpLimit } from './inviteRateLimit.js';
import { loginIpLimit } from './loginRateLimit.js';
import { forgotIpLimit, linkIpLimit } from './passwordRateLimit.js';

// Mounted at /api/v1/auth (app.ts), which is also the refresh cookie's Path.
export const authRouter = Router();

// On the whole router, so every state-changing auth route (login, refresh, logout,
// logout-all) gets the Origin check without having to remember it.
authRouter.use(requireTrustedOrigin(env.CORS_ORIGIN));
// Fills req.cookies. Only here: the browser sends rf_rt only to paths under /api/v1/auth,
// so no other router ever receives a cookie we read. No secret: we don't sign cookies
// (the token itself is random and checked against Redis).
authRouter.use(cookieParser());

// Order: Origin check (above) → per-IP limit → Zod → limits per email → password
// → revoke this browser's old session → new session.
authRouter.post('/login', loginIpLimit, loginHandler);
// Not rate-limited: a refresh token can't be guessed and the route does no expensive work
// (ARCHITECTURE.md §5 "Rate limiting").
authRouter.post('/refresh', refreshHandler);
authRouter.post('/logout', logoutHandler);
// Order: Origin check → per-IP limit (before Zod) → Zod → token pre-check → scrypt
// → transaction (lock tenant, claim token, set password) → log in.
authRouter.post('/invite/accept', acceptInviteIpLimit, acceptInviteHandler);
// Public: the token in the emailed link is the credential. The per-IP limits come before Zod.
authRouter.post('/password/forgot', forgotIpLimit, forgotPasswordHandler);
authRouter.post('/password/reset', linkIpLimit, resetPasswordHandler);
// Checks a password as well as the link, so it counts as a login: the same three limits.
authRouter.post('/email/confirm', loginIpLimit, confirmEmailHandler);
// Under /auth, so the refresh cookie comes along and says which session to keep.
authRouter.patch('/me/password', requireAuth, changePasswordHandler);
authRouter.post('/logout-all', requireAuth, logoutAllHandler);
authRouter.get('/me', requireAuth, meHandler);
