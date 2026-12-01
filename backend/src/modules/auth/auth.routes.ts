import { Router } from 'express';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTrustedOrigin } from '../../middleware/requireTrustedOrigin.js';
import { loginHandler, meHandler } from './auth.controller.js';
import { loginIpLimit } from './loginRateLimit.js';

// Mounted at /api/v1/auth (app.ts), which is also the refresh cookie's Path.
export const authRouter = Router();

// On the whole router, so every future state-changing auth route (refresh, logout, ...)
// gets the Origin check without having to remember it.
authRouter.use(requireTrustedOrigin(env.CORS_ORIGIN));

// Order: Origin check (above) → per-IP limit → Zod → per-email limit → password.
authRouter.post('/login', loginIpLimit, loginHandler);
authRouter.get('/me', requireAuth, meHandler);
