import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../lib/jwt.js';
import { errorHandler } from './errorHandler.js';
import { getAuth, requireAuth, requireRole } from './requireAuth.js';

// A tiny app with only the middleware under test: no database, no real routes.
const app = express();
app.get('/whoami', requireAuth, (req, res) => {
  res.json(getAuth(req));
});
app.get('/owner-only', requireAuth, requireRole('OWNER'), (_req, res) => {
  res.json({ ok: true });
});
// Simulates a route that forgot requireAuth.
app.get('/role-without-auth', requireRole('OWNER'), (_req, res) => {
  res.json({ ok: true });
});
app.use(errorHandler);

const userId = randomUUID();

describe('requireAuth', () => {
  it('returns 401 UNAUTHENTICATED with no Authorization header', async () => {
    const res = await request(app).get('/whoami');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 UNAUTHENTICATED for a non-Bearer scheme', async () => {
    const res = await request(app).get('/whoami').set('Authorization', 'Basic abc123');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 INVALID_TOKEN for a bad token', async () => {
    const res = await request(app).get('/whoami').set('Authorization', 'Bearer nope');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('puts the verified claims on req.auth', async () => {
    const token = await signAccessToken({ userId, role: 'TENANT' });
    const res = await request(app).get('/whoami').set('Authorization', `bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId, role: 'TENANT' });
  });
});

describe('requireRole', () => {
  it('returns 403 FORBIDDEN for the wrong role', async () => {
    const token = await signAccessToken({ userId, role: 'TENANT' });
    const res = await request(app).get('/owner-only').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('lets the allowed role through', async () => {
    const token = await signAccessToken({ userId, role: 'OWNER' });
    const res = await request(app).get('/owner-only').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  it('fails closed with 401 if requireAuth is missing', async () => {
    const token = await signAccessToken({ userId, role: 'OWNER' });
    const res = await request(app)
      .get('/role-without-auth')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
  });
});
