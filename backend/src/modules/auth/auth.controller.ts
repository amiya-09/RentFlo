import type { Request, Response } from 'express';
import { ACCESS_TOKEN_TTL_SECONDS } from '../../lib/jwt.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { loginBodySchema } from './auth.schemas.js';
import { getCurrentUser, login } from './auth.service.js';
import { setRefreshCookie } from './refreshCookie.js';

// Responses carrying tokens or account details must not be stored by browsers or proxies.
function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

export async function loginHandler(req: Request, res: Response): Promise<void> {
  // parse() throws a ZodError on bad input, which errorHandler turns into a 400.
  const body = loginBodySchema.parse(req.body);
  const { accessToken, refreshToken, user } = await login(body);

  setRefreshCookie(res, refreshToken);
  noStore(res);
  res.status(200).json({ accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user });
}

export async function meHandler(req: Request, res: Response): Promise<void> {
  const { userId } = getAuth(req);
  const user = await getCurrentUser(userId);
  noStore(res);
  res.status(200).json({ user });
}
