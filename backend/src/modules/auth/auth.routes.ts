import cookieParser from 'cookie-parser';
import { Router } from 'express';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTrustedOrigin } from '../../middleware/requireTrustedOrigin.js';
import {
  acceptInviteHandler,
  loginHandler,
  logoutAllHandler,
  logoutHandler,
  meHandler,
  refreshHandler,
} from './auth.controller.js';
import { acceptInviteIpLimit } from './inviteRateLimit.js';
import { loginIpLimit } from './loginRateLimit.js';

// Mounted at /api/v1/auth (app.ts), which is also the refresh cookie's Path.
export const authRouter = Router();

// On the whole router, so every state-changing auth route (login, refresh, logout,
// logout-all) gets the Origin check without having to remember it.
authRouter.use(requireTrustedOrigin(env.CORS_ORIGIN));
// Fills req.cookies. Only here: the browser sends rf_rt only to paths under /api/v1/auth,
// so no other router ever receives a cookie we read. No secret: we don't sign cookies
// (the token itself is random and checked against Redis).
authRouter.use(cookieParser());

// Order: Origin check (above) → per-IP limit → Zod → per-email limit → password
// → revoke this browser's old session → new session.
authRouter.post('/login', loginIpLimit, loginHandler);
// Not rate-limited: a refresh token can't be guessed and the route does no expensive work
// (ARCHITECTURE.md §5 "Rate limiting").
authRouter.post('/refresh', refreshHandler);
authRouter.post('/logout', logoutHandler);
// Order: Origin check → per-IP limit (before Zod) → Zod → token pre-check → scrypt
// → transaction (lock tenant, claim token, set password) → log in.
authRouter.post('/invite/accept', acceptInviteIpLimit, acceptInviteHandler);
authRouter.post('/logout-all', requireAuth, logoutAllHandler);
authRouter.get('/me', requireAuth, meHandler);
