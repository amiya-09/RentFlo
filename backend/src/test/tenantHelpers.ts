import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../app.js';
import { ALLOWED_ORIGIN } from './authHelpers.js';
import { fakeMailer } from './fakeMailer.js';

// Shared by the tenant and invite test files. They swap the mailer for fakeMailer with
// vi.mock('.../lib/mailer.js'), so the emailed invite link can be read back here.

// Creates a tenant through the API and returns the raw token from the emailed link.
export async function invitedTenant(owner: string, email = 'priya@example.com') {
  const res = await request(app)
    .post('/api/v1/tenants')
    .set('Authorization', `Bearer ${owner}`)
    .send({ name: 'Priya Sharma', email });
  expect(res.status).toBe(201);
  return {
    tenantId: res.body.tenant.id as string,
    userId: res.body.tenant.userId as string,
    email,
    token: latestToken(),
  };
}

// The raw token from the last invite link the fake mailer "sent".
export function latestToken(): string {
  const link = fakeMailer.sent.at(-1)?.link ?? '';
  const token = /#token=([A-Za-z0-9_-]{43})$/.exec(link)?.[1];
  if (!token) throw new Error(`No invite link was sent (${link})`);
  return token;
}

export function postAccept(body: object, cookie?: string) {
  const req = request(app).post('/api/v1/auth/invite/accept').set('Origin', ALLOWED_ORIGIN);
  return (cookie === undefined ? req : req.set('Cookie', `rf_rt=${cookie}`)).send(body);
}
