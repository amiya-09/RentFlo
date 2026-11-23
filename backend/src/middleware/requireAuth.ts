import type { Request, RequestHandler } from 'express';
import type { Role } from '../../generated/prisma/enums.js';
import { AppError } from '../lib/AppError.js';
import { verifyAccessToken, type AccessTokenClaims } from '../lib/jwt.js';

// "Authorization: Bearer <token>". The scheme name is case-insensitive (RFC 7235).
const BEARER = /^Bearer (\S+)$/i;

// Express 5 forwards a rejected promise from async middleware to the error handler,
// so we can simply throw instead of calling next(err).
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const token = BEARER.exec(req.get('authorization') ?? '')?.[1];
  if (!token) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  req.auth = await verifyAccessToken(token);
  next();
};

// Use after requireAuth: router.post('/', requireAuth, requireRole('OWNER'), handler)
// A function that returns middleware, so each route can pass its own list of roles.
export function requireRole(...allowed: Role[]): RequestHandler {
  return (req, _res, next) => {
    const { role } = getAuth(req);
    if (!allowed.includes(role)) {
      throw new AppError(403, 'You do not have access to this resource', 'FORBIDDEN');
    }
    next();
  };
}

// Handlers call this instead of reading req.auth directly. It turns the optional
// `req.auth` into a definite value, and fails safely (401) if a route forgot requireAuth.
export function getAuth(req: Request): AccessTokenClaims {
  if (!req.auth) {
    throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  }
  return req.auth;
}
