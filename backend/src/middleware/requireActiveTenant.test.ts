import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../lib/jwt.js';
import { errorHandler } from './errorHandler.js';
import { getTenantId } from './requireActiveTenant.js';
import { requireAuth, requireRole } from './requireAuth.js';

// A tiny app with only the middleware under test, like requireAuth.test.ts. It simulates a
// /me route that forgot requireActiveTenant: the token is a valid TENANT token, but nothing
// set req.tenantId. No database is touched: the forgotten middleware is what would have.
const app = express();
app.get('/me-without-active-tenant', requireAuth, requireRole('TENANT'), (req, res) => {
  res.json({ tenantId: getTenantId(req) });
});
app.use(errorHandler);

describe('getTenantId', () => {
  it('fails closed with 401 UNAUTHENTICATED if requireActiveTenant is missing', async () => {
    const token = await signAccessToken({ userId: randomUUID(), role: 'TENANT' });
    const res = await request(app)
      .get('/me-without-active-tenant')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'Authentication required',
    });
    expect(res.body).not.toHaveProperty('tenantId');
  });
});
