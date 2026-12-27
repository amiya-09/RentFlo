import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import { ALLOWED_ORIGIN, getRefreshCookie, PASSWORD, postLogin } from '../../test/authHelpers.js';
import { emailRows, sendDue, tokenInLastEmail } from '../../test/emailHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { invitedTenant, latestToken, postAccept } from '../../test/tenantHelpers.js';
import { LOGIN_EMAIL_LIMIT, LOGIN_IP_LIMIT } from '../auth/loginRateLimit.js';
import { EMAIL_CHANGE_LIMIT } from './tenantEmail.service.js';

// The Owner changes a tenant's email; one who logs in confirms it by a link.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockTenantById: vi.fn(actual.lockTenantById) };
});
vi.mock('../../lib/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/password.js')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
const realPassword =
  await vi.importActual<typeof import('../../lib/password.js')>('../../lib/password.js');
const realLocks = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
  '../../lib/tenantLocks.js',
);

const OLD = 'priya@example.com';
const NEW = 'priya.sharma@example.com';

let owner: string;
beforeEach(async () => {
  fakeMailer.reset();
  owner = await ownerToken();
});

const changeEmail = (tenantId: string, email = NEW) =>
  api(owner).post(`/tenants/${tenantId}/email`, { email });
const publicPost = (path: string, body: object) =>
  request(app).post(`/api/v1/auth${path}`).set('Origin', ALLOWED_ORIGIN).send(body);
const confirm = (token: string, password = PASSWORD) =>
  publicPost('/email/confirm', { token, password });

async function tenantWithPassword(email = OLD) {
  const tenant = await invitedTenant(owner, email);
  expect((await postAccept({ token: tenant.token, password: PASSWORD })).status).toBe(200);
  return tenant;
}
async function emailOf(userId: string) {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email;
}
// The link in the email to the new address.
async function confirmLink(tenantId: string, email = NEW) {
  expect((await changeEmail(tenantId, email)).status).toBe(200);
  const { messages } = await sendDue();
  expect(messages.map((message) => message.to)).toEqual([email]);
  return tokenInLastEmail('confirm-email');
}

describe('a tenant who cannot log in yet', () => {
  it('gets the new address at once, and the old invite stops working', async () => {
    const { tenantId, token } = await invitedTenant(owner);
    const res = await changeEmail(tenantId, `  ${NEW.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      result: 'CHANGED',
      cancelledInvites: 1,
      tenant: { id: tenantId, email: NEW },
    });
    expect(res.body.tenant).not.toHaveProperty('pendingEmail');
    expect((await postAccept({ token, password: PASSWORD })).status).toBe(400);

    await api(owner).post(`/tenants/${tenantId}/invite`, {});
    expect(fakeMailer.sent.at(-1)!.to).toBe(NEW);
    expect((await postAccept({ token: latestToken(), password: PASSWORD })).status).toBe(200);
    expect((await postLogin({ email: NEW, password: PASSWORD })).status).toBe(200);
  });

  it('tells the old address, without the new one', async () => {
    const { tenantId, userId } = await invitedTenant(owner);
    await changeEmail(tenantId);
    const { messages } = await sendDue();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.to).toBe(OLD);
    expect(JSON.stringify(messages[0])).not.toContain(NEW);
    const rows = await emailRows('EMAIL_CHANGED');
    expect(JSON.stringify([rows[0]!.toEmail, rows[0]!.data, rows[0]!.dedupeKey])).not.toContain(
      NEW,
    );
    const audit = await prisma.auditLog.findFirst({ where: { action: 'TENANT_EMAIL_CHANGED' } });
    expect(audit).toMatchObject({
      entityId: tenantId,
      actorType: 'OWNER',
      before: { email: OLD },
      after: { email: NEW, cancelledInvites: 1 },
    });
    expect(await emailOf(userId)).toBe(NEW);
  });

  it('frees a wrong address stuck on an archived account', async () => {
    // Somebody's email, typed on the wrong tenant, who was then archived.
    const wrong = await tenantWithPassword('asha@example.com');
    expect((await api(owner).post(`/tenants/${wrong.tenantId}/archive`, {})).status).toBe(200);
    const taken = await api(owner).post('/tenants', { name: 'Asha', email: 'asha@example.com' });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({
      code: 'EMAIL_TAKEN',
      tenant: { id: wrong.tenantId, archived: true },
    });
    const { tenant } = taken.body.error;
    const moved = await changeEmail(tenant.id, 'archived@example.com');
    expect(moved.body).toMatchObject({ result: 'CHANGED' });
    expect(moved.body.tenant.archivedAt).not.toBeNull();
    const again = await api(owner).post('/tenants', { name: 'Asha', email: 'asha@example.com' });
    expect(again.status).toBe(201);
  });

  it('ends a reset link that went to the old address', async () => {
    const { tenantId } = await tenantWithPassword();
    await publicPost('/password/forgot', { email: OLD });
    await vi.waitFor(async () => expect(await emailRows('PASSWORD_RESET')).toHaveLength(1));
    await sendDue();
    const token = tokenInLastEmail('reset-password');
    // Off without disable-login, which would end the link by itself.
    await prisma.user.updateMany({ where: { email: OLD }, data: { loginEnabled: false } });
    expect((await changeEmail(tenantId)).body.result).toBe('CHANGED');
    await prisma.user.updateMany({ where: { email: NEW }, data: { loginEnabled: true } });
    const res = await publicPost('/password/reset', { token, password: 'a brand new password' });
    expect(res.status).toBe(400);
  });
});

describe('a tenant who logs in', () => {
  it('keeps the old address until they open the link', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const session = getRefreshCookie(await postLogin({ email: OLD, password: PASSWORD })).value;
    const res = await changeEmail(tenantId);
    expect(res.body).toMatchObject({
      result: 'AWAITING_CONFIRMATION',
      cancelledInvites: 0,
      tenant: { email: OLD, pendingEmail: { newEmail: NEW } },
    });
    const { messages } = await sendDue();
    expect(messages.map((message) => message.to)).toEqual([NEW]);
    const token = tokenInLastEmail('confirm-email');
    const shown = await api(owner).get(`/tenants/${tenantId}`);
    expect(shown.body.tenant).toMatchObject({ email: OLD, pendingEmail: { newEmail: NEW } });
    expect((await postLogin({ email: OLD, password: PASSWORD })).status).toBe(200);

    expect((await confirm(token)).status).toBe(204);
    expect(await emailOf(userId)).toBe(NEW);
    expect((await postLogin({ email: OLD, password: PASSWORD })).status).toBe(401);
    expect((await postLogin({ email: NEW, password: PASSWORD })).status).toBe(200);
    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `rf_rt=${session}`);
    expect(refreshed.status).toBe(200);
    const after = await api(owner).get(`/tenants/${tenantId}`);
    expect(after.body.tenant).not.toHaveProperty('pendingEmail');

    const notice = (await sendDue()).messages;
    expect(notice.map((message) => message.to)).toEqual([OLD]);
    expect(JSON.stringify(notice)).not.toContain(NEW);
    expect((await confirm(token)).status).toBe(400); // once only
  });

  it('only the latest request counts', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const first = await confirmLink(tenantId, 'typo@example.com');
    const second = await confirmLink(tenantId);
    expect((await confirm(first)).status).toBe(400);
    expect((await confirm(second)).status).toBe(204);
    expect(await emailOf(userId)).toBe(NEW);
  });

  it('an earlier request still waiting in the queue is never sent', async () => {
    const { tenantId } = await tenantWithPassword();
    await changeEmail(tenantId, 'typo@example.com');
    await confirmLink(tenantId);
  });

  it('refuses expired links and links of a login switched off since', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const expired = await confirmLink(tenantId);
    await prisma.authToken.updateMany({
      where: { type: 'EMAIL_CHANGE' },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect((await confirm(expired)).body.error.code).toBe('INVALID_EMAIL_LINK');
    expect((await api(owner).get(`/tenants/${tenantId}`)).body.tenant).not.toHaveProperty(
      'pendingEmail',
    );
    const disabled = await confirmLink(tenantId);
    await api(owner).post(`/tenants/${tenantId}/disable-login`, {});
    expect((await confirm(disabled)).status).toBe(400);
    expect(await emailOf(userId)).toBe(OLD);
  });
});

describe('the current password, which the link alone does not replace', () => {
  it('stops a stranger at a mistyped address from taking over the login', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const token = await confirmLink(tenantId, 'stranger@example.com');
    const guess = await confirm(token, 'a guess');
    expect(guess.status).toBe(400);
    expect(guess.body.error.code).toBe('WRONG_PASSWORD');
    expect(guess.body.error.details[0].path).toEqual(['password']);
    expect(JSON.stringify(guess.body)).not.toContain(OLD);
    const none = await publicPost('/email/confirm', { token });
    expect(none.status).toBe(400);
    expect(none.body.error.details[0].path).toEqual(['password']);

    // Nor can they ask for a new password: their address belongs to no account.
    expect((await publicPost('/password/forgot', { email: 'stranger@example.com' })).status).toBe(
      200,
    );
    await wait(200);
    expect(await emailRows('PASSWORD_RESET')).toEqual([]);
    expect(await emailRows('EMAIL_CHANGED')).toEqual([]);
    expect(await emailOf(userId)).toBe(OLD);
    expect((await postLogin({ email: OLD, password: PASSWORD })).status).toBe(200);
    // A wrong password doesn't use the link up, or a typing mistake would.
    expect((await confirm(token)).status).toBe(204);
  });

  it('counts wrong ones with the wrong ones on the login page', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const token = await confirmLink(tenantId);
    for (let i = 0; i < LOGIN_EMAIL_LIMIT / 2; i += 1) {
      expect((await confirm(token, 'a guess')).status).toBe(400);
      expect((await postLogin({ email: OLD, password: 'a guess' })).status).toBe(401);
    }
    const right = await confirm(token);
    expect(right.status).toBe(429);
    expect(right.headers['retry-after']).toBeDefined();
    expect((await postLogin({ email: OLD, password: PASSWORD })).status).toBe(429);
    expect(await emailOf(userId)).toBe(OLD);
  });

  it('counts against the address it comes from, whatever is sent', async () => {
    for (let i = 0; i < LOGIN_IP_LIMIT; i += 1) {
      expect((await publicPost('/email/confirm', {})).status).toBe(400);
    }
    expect((await confirm('junk')).status).toBe(429);
    expect((await postLogin({ email: OLD, password: PASSWORD })).status).toBe(429);
  });

  it('forgotten: the Owner turns the login off, changes the email and turns it back on', async () => {
    const { tenantId } = await tenantWithPassword();
    const pending = await confirmLink(tenantId);
    const post = (path: string, body = {}) => api(owner).post(`/tenants/${tenantId}${path}`, body);
    expect((await post('/disable-login')).status).toBe(200);
    expect((await post('/email', { email: NEW })).body.result).toBe('CHANGED');
    expect((await post('/enable-login')).status).toBe(200);
    expect((await confirm(pending)).status).toBe(400); // the earlier link has ended

    // The new address can now ask for a password, and the old one can't.
    await publicPost('/password/forgot', { email: OLD });
    await publicPost('/password/forgot', { email: NEW });
    await vi.waitFor(async () => expect(await emailRows('PASSWORD_RESET')).toHaveLength(1));
    const { messages } = await sendDue();
    expect(messages.map((message) => message.to).sort()).toEqual([NEW, OLD].sort()); // OLD: notice
    const token = tokenInLastEmail('reset-password');
    const password = 'a brand new password';
    expect((await publicPost('/password/reset', { token, password })).status).toBe(204);
    expect((await postLogin({ email: NEW, password })).status).toBe(200);
  });

  it('race: a password reset while the old one is being checked wins', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    await publicPost('/password/forgot', { email: OLD });
    await vi.waitFor(async () => expect(await emailRows('PASSWORD_RESET')).toHaveLength(1));
    await sendDue();
    const resetToken = tokenInLastEmail('reset-password');
    const token = await confirmLink(tenantId);
    const checked = pauseAfter(vi.mocked(verifyPassword), realPassword.verifyPassword, 800);
    const change = track(confirm(token));
    await checked;
    const password = 'a brand new password';
    expect((await publicPost('/password/reset', { token: resetToken, password })).status).toBe(204);
    expect(change.isDone()).toBe(false);
    expect((await change.promise).body.error.code).toBe('WRONG_PASSWORD');
    expect(await emailOf(userId)).toBe(OLD);
    expect((await confirm(token, password)).status).toBe(204);
  });
});

describe('an address somebody else has', () => {
  it('tells the Owner whose it is', async () => {
    const meera = await invitedTenant(owner, 'meera@example.com');
    const pending = await invitedTenant(owner);
    const active = await tenantWithPassword('arjun@example.com');
    for (const tenantId of [pending.tenantId, active.tenantId]) {
      const res = await changeEmail(tenantId, 'meera@example.com');
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'EMAIL_TAKEN',
        tenant: { id: meera.tenantId, archived: false },
      });
    }
    // The Owner's own login: there's no tenant to point to.
    const own = await changeEmail(pending.tenantId, 'owner@example.com');
    expect(own.status).toBe(409);
    expect(own.body.error).toMatchObject({ code: 'EMAIL_TAKEN', tenant: null });
    expect(await emailRows()).toEqual([]);
  });

  it('tells the tenant nothing, when it was taken after the link was sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tenantId, userId } = await tenantWithPassword();
    const token = await confirmLink(tenantId);
    const rival = await invitedTenant(owner, NEW);
    const taken = await confirm(token);
    const junk = await confirm('junk');
    expect(taken.status).toBe(400);
    expect(taken.body).toEqual(junk.body);
    expect(JSON.stringify(taken.body)).not.toContain(rival.tenantId);
    expect(await emailOf(userId)).toBe(OLD);
  });
});

it('refuses the same address, a bad one, an unknown tenant, tenants and too many tries', async () => {
  const { tenantId } = await invitedTenant(owner);
  const same = await changeEmail(tenantId, OLD);
  expect(same.status).toBe(400);
  expect(same.body.error.details[0].path).toEqual(['email']);
  expect((await changeEmail(tenantId, 'nope')).status).toBe(400);
  expect((await changeEmail('00000000-0000-4000-8000-000000000000')).status).toBe(404);
  const asTenant = await api(await tokenOf(tenantId)).post(`/tenants/${tenantId}/email`, {
    email: NEW,
  });
  expect(asTenant.status).toBe(403);
  for (let i = 1; i < EMAIL_CHANGE_LIMIT; i += 1) await changeEmail(tenantId, OLD);
  expect((await changeEmail(tenantId)).status).toBe(429);
});

describe('at the same moment', () => {
  it('race: five uses of one confirm link change the email once', async () => {
    const { tenantId } = await tenantWithPassword();
    const token = await confirmLink(tenantId);
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => confirm(token)));
    expect(answers.map((res) => res.status).sort()).toEqual([204, 400, 400, 400, 400]);
    expect(await emailRows('EMAIL_CHANGED')).toHaveLength(1);
  });

  it('race: an invite accepted while the email changes is refused', async () => {
    const { tenantId, userId, token } = await invitedTenant(owner);
    const locked = pauseAfter(vi.mocked(lockTenantById), realLocks.lockTenantById);
    const change = track(changeEmail(tenantId));
    await locked;
    const accept = await postAccept({ token, password: PASSWORD });
    expect(accept.status).toBe(400);
    expect((await change.promise).body.result).toBe('CHANGED');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user).toMatchObject({ email: NEW, passwordHash: null });
  });

  it('race: a link used while the Owner asks for another address does nothing', async () => {
    const { tenantId, userId } = await tenantWithPassword();
    const token = await confirmLink(tenantId);
    const locked = pauseAfter(vi.mocked(lockTenantById), realLocks.lockTenantById);
    const change = track(changeEmail(tenantId, 'third@example.com'));
    await locked;
    expect((await confirm(token)).status).toBe(400);
    expect((await change.promise).body.result).toBe('AWAITING_CONFIRMATION');
    expect(await emailOf(userId)).toBe(OLD);
  });
});
