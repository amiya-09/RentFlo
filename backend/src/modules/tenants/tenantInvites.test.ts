import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { invitedTenant } from '../../test/tenantHelpers.js';
import { inviteTenant } from './tenantInvites.js';

// inviteTenant's keepLiveInvite option, which only activation (piece 22) uses. The re-send
// path (keepLiveInvite: false) is covered through the API in tenants.routes.test.ts.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

beforeEach(() => {
  fakeMailer.reset();
});

async function owner(): Promise<{ token: string; claims: AccessTokenClaims }> {
  const user = await createUser({ email: 'owner@example.com', role: 'OWNER' });
  const claims: AccessTokenClaims = { userId: user.id, role: 'OWNER' };
  return { token: await signAccessToken(claims), claims };
}

async function tenantWithoutInvite(token: string, email: string) {
  const res = await request(app)
    .post('/api/v1/tenants')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Rahul Verma', email, sendInvite: false });
  expect(res.status).toBe(201);
  return { tenantId: res.body.tenant.id as string, userId: res.body.tenant.userId as string };
}

const KEEP = { keepLiveInvite: true };

describe('inviteTenant with keepLiveInvite', () => {
  it('leaves a live invite alone (no new token, email or audit); invites once it has expired', async () => {
    const { token, claims } = await owner();
    const tenant = await invitedTenant(token);
    fakeMailer.reset();
    const before = await prisma.authToken.findMany({ where: { userId: tenant.userId } });

    expect(await inviteTenant(tenant.tenantId, claims, '127.0.0.1', KEEP)).toEqual({
      outcome: 'SKIPPED',
      reason: 'ALREADY_INVITED',
    });
    expect(await prisma.authToken.findMany({ where: { userId: tenant.userId } })).toEqual(before);
    expect(fakeMailer.attempts).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: 'TENANT_INVITED' } })).toBe(1);

    // Once the link has expired, the same call sends a fresh one.
    await prisma.authToken.updateMany({
      where: { userId: tenant.userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const sent = await inviteTenant(tenant.tenantId, claims, '127.0.0.1', KEEP);
    expect(sent.outcome).toBe('SENT');
    expect(fakeMailer.sent.map((email) => email.to)).toEqual([tenant.email]);
  });

  it('skips a tenant with a password or disabled login, and invites one never invited', async () => {
    const { token, claims } = await owner();
    const withPassword = await tenantWithoutInvite(token, 'rahul@example.com');
    await prisma.user.update({
      where: { id: withPassword.userId },
      data: { passwordHash: 'not-a-real-hash' },
    });
    const disabled = await tenantWithoutInvite(token, 'sunita@example.com');
    await prisma.user.update({ where: { id: disabled.userId }, data: { loginEnabled: false } });
    const fresh = await tenantWithoutInvite(token, 'arjun@example.com');

    expect(await inviteTenant(withPassword.tenantId, claims, '127.0.0.1', KEEP)).toEqual({
      outcome: 'SKIPPED',
      reason: 'HAS_PASSWORD',
    });
    expect(await inviteTenant(disabled.tenantId, claims, '127.0.0.1', KEEP)).toEqual({
      outcome: 'SKIPPED',
      reason: 'LOGIN_DISABLED',
    });
    expect((await inviteTenant(fresh.tenantId, claims, '127.0.0.1', KEEP)).outcome).toBe('SENT');
    expect(fakeMailer.sent.map((email) => email.to)).toEqual(['arjun@example.com']);
    expect(await prisma.authToken.count({ where: { userId: withPassword.userId } })).toBe(0);
    expect(await prisma.authToken.count({ where: { userId: disabled.userId } })).toBe(0);
  });
});
