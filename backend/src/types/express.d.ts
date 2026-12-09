import type { AccessTokenClaims } from '../lib/jwt.js';

// Declaration merging: adds `auth` to Express's own Request interface, so `req.auth`
// is typed everywhere without casting. requireAuth sets it.
// It's optional because routes that don't use requireAuth never have it; read it
// with getAuth(req), which narrows it to AccessTokenClaims.
declare global {
  namespace Express {
    interface Request {
      auth?: AccessTokenClaims;
      // The logged-in tenant's Tenant id, on /me routes (requireActiveTenant sets it from
      // the token's userId). Read it with getTenantId(req).
      tenantId?: string;
    }
  }
}
