import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { recordAudit } from '../../lib/audit.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { INVITE_TTL_SECONDS } from '../../lib/inviteTokens.js';
import { INVITE_RESEND_LIMIT } from './tenants.service.js';

// Swap the mailer strategy for the fake. vi.mock is hoisted above the imports, so the
// tenants service gets the fake too. The factory imports it itself because hoisted code
// runs before this file's own imports.
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

// The real recordAudit, wrapped in vi.fn so one test can make it fail inside the transaction.
vi.mock('../../lib/audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/audit.js')>();
  return { ...actual, recordAudit: vi.fn(actual.recordAudit) };
});
const recordAuditSpy = vi.mocked(recordAudit);

const APP_URL = 'http://localhost:5173'; // vitest.config.ts
const LINK = /^http:\/\/localhost:5173\/accept-invite#token=([A-Za-z0-9_-]{43})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Computed here, not with lib/tokens.ts, so the test doesn't trust the code it checks.
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

beforeEach(() => {
  fakeMailer.reset();
  recordAuditSpy.mockClear();
});

async function ownerToken(): Promise<{ id: string; token: string }> {
  const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
  return { id: owner.id, token: await signAccessToken({ userId: owner.id, role: 'OWNER' }) };
}

function postTenant(token: string, body: object) {
  return request(app).post('/api/v1/tenants').set('Authorization', `Bearer ${token}`).send(body);
}

function postInvite(token: string, tenantId: string) {
  return request(app)
    .post(`/api/v1/tenants/${tenantId}/invite`)
    .set('Authorization', `Bearer ${token}`);
}

// The raw token from the link the fake mailer was asked to send.
function tokenFromLink(link: string): string {
  const match = LINK.exec(link);
  if (!match?.[1]) throw new Error(`Not an invite link: ${link}`);
  return match[1];
}

// Invite tokens a tenant could still use right now.
function liveInvites(userId: string) {
  return prisma.authToken.findMany({
    where: { userId, type: 'INVITE', usedAt: null, expiresAt: { gt: new Date() } },
  });
}

// A tenant created without an invite, ready for re-send tests.
async function tenantWithoutInvite(token: string, email = 'priya@example.com') {
  const res = await postTenant(token, { name: 'Priya Sharma', email, sendInvite: false });
  expect(res.status).toBe(201);
  return res.body.tenant as { id: string; userId: string };
}

describe('POST /api/v1/tenants', () => {
  it('creates a tenant user and profile, and returns them without secrets', async () => {
    const { token } = await ownerToken();
    const before = Date.now();

    const res = await postTenant(token, {
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: '98765 43210',
    });

    expect(res.status).toBe(201);
    expect(res.body.tenant).toMatchObject({
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: '+919876543210',
      loginEnabled: true,
      hasPassword: false,
      archivedAt: null,
    });
    expect(res.body.invite.emailSent).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|tokenHash|token=/);

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: 'priya@example.com' },
      include: { tenant: true },
    });
    expect(user).toMatchObject({ role: 'TENANT', passwordHash: null, loginEnabled: true });
    expect(user.tenant?.id).toBe(res.body.tenant.id);

    const [invite, ...others] = await prisma.authToken.findMany({ where: { userId: user.id } });
    expect(others).toHaveLength(0);
    expect(invite?.type).toBe('INVITE');
    expect(invite?.usedAt).toBeNull();
    const ttl = (invite?.expiresAt.getTime() ?? 0) - before;
    expect(ttl).toBeGreaterThan(INVITE_TTL_SECONDS * 1000 - 5_000);
    expect(ttl).toBeLessThan(INVITE_TTL_SECONDS * 1000 + 5_000);
  });

  it('emails one link with the token in the URL fragment', async () => {
    const { token } = await ownerToken();
    await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });

    expect(fakeMailer.sent).toHaveLength(1);
    const [email] = fakeMailer.sent;
    expect(email).toMatchObject({ to: 'priya@example.com', name: 'Priya Sharma' });
    expect(email?.link.startsWith(`${APP_URL}/accept-invite#token=`)).toBe(true);
    expect(email?.link).toMatch(LINK);
  });

  it('stores only the SHA-256 of the token, never the token itself', async () => {
    const { token } = await ownerToken();
    const res = await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });
    const raw = tokenFromLink(fakeMailer.sent[0]?.link ?? '');

    const stored = await prisma.authToken.findFirstOrThrow({
      where: { userId: res.body.tenant.userId },
    });
    expect(stored.tokenHash).toBe(sha256(raw));
    expect(stored.tokenHash).not.toBe(raw);

    // The raw token is in no table and not in the response.
    const tokens = JSON.stringify(await prisma.authToken.findMany());
    const audits = JSON.stringify(await prisma.auditLog.findMany());
    expect(tokens).not.toContain(raw);
    expect(audits).not.toContain(raw);
    expect(audits).not.toContain(stored.tokenHash);
    expect(JSON.stringify(res.body)).not.toContain(raw);
  });

  it('writes one TENANT_INVITED audit row', async () => {
    const { id: ownerId, token } = await ownerToken();
    const res = await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });

    const rows = await prisma.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerId,
      action: 'TENANT_INVITED',
      entityType: 'TENANT',
      entityId: res.body.tenant.id,
      after: {
        email: 'priya@example.com',
        expiresAt: res.body.invite.expiresAt,
        replacedInvites: 0,
      },
    });
    expect(['127.0.0.1', '::1']).toContain(rows[0]?.ip);
  });

  it('trims and lowercases the email', async () => {
    const { token } = await ownerToken();
    const res = await postTenant(token, { name: 'Priya Sharma', email: '  Priya@Example.COM ' });
    expect(res.status).toBe(201);
    expect(res.body.tenant.email).toBe('priya@example.com');
  });

  it('with sendInvite false: no token, no audit row, no email', async () => {
    const { token } = await ownerToken();
    const res = await postTenant(token, {
      name: 'Priya Sharma',
      email: 'priya@example.com',
      sendInvite: false,
    });

    expect(res.status).toBe(201);
    expect(res.body.invite).toBeNull();
    expect(await prisma.authToken.count()).toBe(0);
    expect(await prisma.auditLog.count()).toBe(0);
    expect(fakeMailer.attempts).toHaveLength(0);
  });

  it("answers 409 EMAIL_TAKEN for a tenant's or the Owner's email", async () => {
    const { token } = await ownerToken();
    await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });

    const again = await postTenant(token, { name: 'Someone Else', email: 'PRIYA@example.com' });
    const owners = await postTenant(token, { name: 'Someone Else', email: 'owner@example.com' });

    for (const res of [again, owners]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EMAIL_TAKEN');
    }
    expect(await prisma.tenant.count()).toBe(1);
    expect(await prisma.authToken.count()).toBe(1);
    expect(fakeMailer.sent).toHaveLength(1); // only the first create's
  });

  it('lets exactly one of two simultaneous creates with one email succeed', async () => {
    const { token } = await ownerToken();
    const body = { name: 'Priya Sharma', email: 'priya@example.com' };

    const responses = await Promise.all([postTenant(token, body), postTenant(token, body)]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.user.count({ where: { email: 'priya@example.com' } })).toBe(1);
    expect(fakeMailer.sent).toHaveLength(1);
  });

  it('saves nothing and sends nothing if the transaction fails midway', async () => {
    const { token } = await ownerToken();
    recordAuditSpy.mockRejectedValueOnce(new Error('audit insert failed'));

    const res = await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });

    expect(res.status).toBe(500);
    // The user, profile and token were inserted, then rolled back with the transaction.
    expect(await prisma.user.count({ where: { role: 'TENANT' } })).toBe(0);
    expect(await prisma.tenant.count()).toBe(0);
    expect(await prisma.authToken.count()).toBe(0);
    expect(fakeMailer.attempts).toHaveLength(0);
  });

  it('still answers 201 if the email fails after commit, and never logs the link', async () => {
    const { token } = await ownerToken();
    fakeMailer.failNextSend();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });

      expect(res.status).toBe(201);
      expect(res.body.invite.emailSent).toBe(false);
      expect(await prisma.tenant.count()).toBe(1);
      expect(await liveInvites(res.body.tenant.userId)).toHaveLength(1);

      const raw = tokenFromLink(fakeMailer.attempts[0]?.link ?? '');
      expect(logged).toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain(raw);
    } finally {
      logged.mockRestore();
    }
  });

  it('validates the name, email and phone, and stores phones as +91 numbers', async () => {
    const { token } = await ownerToken();
    const bad = [
      { name: 'x'.repeat(101), email: 'a@example.com' },
      { name: '   ', email: 'a@example.com' },
      { name: 'Priya', email: 'not-an-email' },
      { name: 'Priya', email: 'a@example.com', phone: '12345' },
      { name: 'Priya', email: 'a@example.com', phone: '5876543210' }, // mobiles start 6–9
    ];
    for (const body of bad) {
      const res = await postTenant(token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await prisma.tenant.count()).toBe(0);

    const accepted = ['+91 98765 43210', '098765-43210', '919876543210', '9876543210'];
    for (const [i, phone] of accepted.entries()) {
      const res = await postTenant(token, { name: 'Priya', email: `p${i}@example.com`, phone });
      expect(res.status).toBe(201);
      expect(res.body.tenant.phone).toBe('+919876543210');
    }
  });
});

describe('who may call the tenant routes', () => {
  it('answers 401 without an access token', async () => {
    expect((await request(app).post('/api/v1/tenants').send({})).status).toBe(401);
    expect((await request(app).post(`/api/v1/tenants/${randomUUID()}/invite`)).status).toBe(401);
  });

  it('answers 403 to a tenant on both routes', async () => {
    const tenant = await createUser();
    const token = await signAccessToken({ userId: tenant.id, role: 'TENANT' });

    const create = await postTenant(token, { name: 'Priya', email: 'priya@example.com' });
    const invite = await postInvite(token, randomUUID());

    for (const res of [create, invite]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(await prisma.tenant.count()).toBe(0);
  });

  it('answers 401 TOKEN_EXPIRED to an expired Owner token', async () => {
    const owner = await createUser({ email: 'owner@example.com', role: 'OWNER' });
    // Fake only Date, as in jwt.test.ts, to sign a token 16 minutes in the past.
    vi.useFakeTimers({ toFake: ['Date'] });
    let token: string;
    try {
      vi.setSystemTime(Date.now() - 16 * 60 * 1000);
      token = await signAccessToken({ userId: owner.id, role: 'OWNER' });
    } finally {
      vi.useRealTimers();
    }

    const res = await postTenant(token, { name: 'Priya', email: 'priya@example.com' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });
});

describe('POST /api/v1/tenants/:id/invite', () => {
  it('sends a first invite to a tenant created without one', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);

    const res = await postInvite(token, tenant.id);

    expect(res.status).toBe(200);
    expect(res.body.invite.emailSent).toBe(true);
    expect(await liveInvites(tenant.userId)).toHaveLength(1);
    expect(fakeMailer.sent.map((e) => e.to)).toEqual(['priya@example.com']);
    const audit = await prisma.auditLog.findFirstOrThrow();
    expect(audit).toMatchObject({ action: 'TENANT_INVITED', entityId: tenant.id });
    expect(audit.after).toMatchObject({ replacedInvites: 0 });
  });

  it('expires the previous invite, so only the newest link works', async () => {
    const { token } = await ownerToken();
    const created = await postTenant(token, { name: 'Priya Sharma', email: 'priya@example.com' });
    const firstRaw = tokenFromLink(fakeMailer.sent[0]?.link ?? '');

    const res = await postInvite(token, created.body.tenant.id);
    expect(res.status).toBe(200);
    const secondRaw = tokenFromLink(fakeMailer.sent[1]?.link ?? '');

    const live = await liveInvites(created.body.tenant.userId);
    expect(live.map((t) => t.tokenHash)).toEqual([sha256(secondRaw)]);
    const first = await prisma.authToken.findUniqueOrThrow({
      where: { tokenHash: sha256(firstRaw) },
    });
    expect(first.expiresAt.getTime()).toBeLessThanOrEqual(Date.now()); // kept, but expired
    expect(
      (await prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' } }))[1]?.after,
    ).toMatchObject({
      replacedInvites: 1,
    });
  });

  it('leaves used and already-expired tokens untouched', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    const longAgo = new Date(Date.now() - 30 * DAY_MS);
    const used = await prisma.authToken.create({
      data: {
        userId: tenant.userId,
        type: 'INVITE',
        tokenHash: sha256('used'),
        expiresAt: new Date(Date.now() + DAY_MS),
        usedAt: longAgo,
      },
    });
    const expired = await prisma.authToken.create({
      data: { userId: tenant.userId, type: 'INVITE', tokenHash: sha256('old'), expiresAt: longAgo },
    });

    expect((await postInvite(token, tenant.id)).status).toBe(200);

    expect(await prisma.authToken.findUniqueOrThrow({ where: { id: used.id } })).toEqual(used);
    expect(await prisma.authToken.findUniqueOrThrow({ where: { id: expired.id } })).toEqual(
      expired,
    );
  });

  it('leaves exactly one live invite when a second re-send arrives mid-transaction', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);

    // Fired together, the two transactions are so short that they rarely overlap, so the
    // test passed even without the lock. Instead, hold the first one open: its audit write
    // waits 300 ms (after it has inserted its token, before commit), and the second re-send
    // starts inside that window. With FOR UPDATE the second waits for the first to commit,
    // then expires its token. Without it, the second can't see the uncommitted token, and
    // both stay live.
    const real = await vi.importActual<typeof import('../../lib/audit.js')>('../../lib/audit.js');
    let firstIsInside!: () => void;
    const inside = new Promise<void>((resolve) => (firstIsInside = resolve));
    recordAuditSpy.mockImplementationOnce(async (tx, entry) => {
      firstIsInside();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await real.recordAudit(tx, entry);
    });

    const first = postInvite(token, tenant.id).then((res) => res); // .then() sends it
    await inside;
    const second = await postInvite(token, tenant.id);

    expect([(await first).status, second.status]).toEqual([200, 200]);
    expect(await liveInvites(tenant.userId)).toHaveLength(1);
  });

  it('refuses an archived tenant (409) and changes nothing', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    await prisma.tenant.update({ where: { id: tenant.id }, data: { archivedAt: new Date() } });

    const res = await postInvite(token, tenant.id);

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVITE_NOT_ALLOWED',
      message: 'This tenant is archived. Unarchive them before sending an invite.',
    });
    expect(await prisma.authToken.count()).toBe(0);
    expect(await prisma.auditLog.count()).toBe(0);
    expect(fakeMailer.attempts).toHaveLength(0);
  });

  it('refuses a tenant whose login is disabled (409)', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    await prisma.user.update({ where: { id: tenant.userId }, data: { loginEnabled: false } });

    const res = await postInvite(token, tenant.id);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVITE_NOT_ALLOWED');
    expect(res.body.error.message).toMatch(/disabled/);
    expect(await prisma.authToken.count()).toBe(0);
  });

  it('refuses a tenant who already set a password (409)', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    await prisma.user.update({
      where: { id: tenant.userId },
      data: { passwordHash: 'scrypt$placeholder' },
    });

    const res = await postInvite(token, tenant.id);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVITE_NOT_ALLOWED');
    expect(res.body.error.message).toMatch(/already/);
    expect(await prisma.authToken.count()).toBe(0);
  });

  it('answers 404 for an unknown or malformed id', async () => {
    const { token } = await ownerToken();
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const res = await postInvite(token, id);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
  });

  it('answers 502 if the email fails, with the new invite already saved', async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    fakeMailer.failNextSend();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await postInvite(token, tenant.id);

      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EMAIL_SEND_FAILED');
      expect(await liveInvites(tenant.userId)).toHaveLength(1);
      expect(await prisma.auditLog.count()).toBe(1);
      const raw = tokenFromLink(fakeMailer.attempts[0]?.link ?? '');
      expect(JSON.stringify(logged.mock.calls)).not.toContain(raw);
    } finally {
      logged.mockRestore();
    }
  });

  it(`allows ${INVITE_RESEND_LIMIT} re-sends per tenant per hour, then 429`, async () => {
    const { token } = await ownerToken();
    const tenant = await tenantWithoutInvite(token);
    for (let i = 0; i < INVITE_RESEND_LIMIT; i++) {
      expect((await postInvite(token, tenant.id)).status).toBe(200);
    }

    const res = await postInvite(token, tenant.id);

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.get('Retry-After'))).toBeGreaterThan(0);
    expect(fakeMailer.sent).toHaveLength(INVITE_RESEND_LIMIT);
    // Another tenant has their own count.
    const other = await tenantWithoutInvite(token, 'rahul@example.com');
    expect((await postInvite(token, other.id)).status).toBe(200);
  });
});
