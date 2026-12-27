import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { validationFailed } from '../../lib/AppError.js';
import { refuseBreachedPassword } from '../../lib/breachedPassword.js';
import { verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import {
  ALLOWED_ORIGIN,
  createUser,
  getRefreshCookie,
  PASSWORD,
  postLogin,
  sessionKeys,
} from '../../test/authHelpers.js';
import { emailRows, sendDue, tokenInLastEmail } from '../../test/emailHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { invitedTenant, postAccept } from '../../test/tenantHelpers.js';
import { FORGOT_EMAIL_LIMIT, FORGOT_IP_LIMIT, LINK_IP_LIMIT } from './passwordRateLimit.js';

// Forgotten, reset and changed passwords, against the real app.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../../lib/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/password.js')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
const refuseSpy = vi.mocked(refuseBreachedPassword);
const realPassword =
  await vi.importActual<typeof import('../../lib/password.js')>('../../lib/password.js');

const NEW = 'a completely different password';
const EMAIL = 'priya@example.com';

beforeEach(() => {
  fakeMailer.reset();
  refuseSpy.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
});

function post(path: string, body: object) {
  return request(app).post(`/api/v1/auth${path}`).set('Origin', ALLOWED_ORIGIN).send(body);
}
const forgot = (email: string) => post('/password/forgot', { email });
const reset = (token: string, password = NEW) => post('/password/reset', { token, password });

function change(accessToken: string, body: object, cookie?: string) {
  const req = request(app)
    .patch('/api/v1/auth/me/password')
    .set('Origin', ALLOWED_ORIGIN)
    .set('Authorization', `Bearer ${accessToken}`);
  return (cookie === undefined ? req : req.set('Cookie', `rf_rt=${cookie}`)).send(body);
}

// The lookup runs after the answer, so give it a moment.
async function queuedResets(expected: number) {
  await vi.waitFor(async () => {
    expect(await emailRows('PASSWORD_RESET')).toHaveLength(expected);
  });
}

async function linkFor(email = EMAIL): Promise<string> {
  expect((await forgot(email)).status).toBe(200);
  await vi.waitFor(async () => {
    expect(await prisma.notificationLog.count({ where: { status: 'QUEUED' } })).toBe(1);
  });
  await sendDue();
  return tokenInLastEmail('reset-password');
}

describe('POST /auth/password/forgot', () => {
  it('gives the same answer whoever asks, and emails a link only where one is of use', async () => {
    await createUser({ email: EMAIL });
    await createUser({ email: 'disabled@example.com', loginEnabled: false });
    await createUser({ email: 'invited@example.com', password: null });
    const emails = [EMAIL, 'nobody@example.com', 'disabled@example.com', 'invited@example.com'];
    const answers = [];
    for (const email of emails) {
      const res = await forgot(email);
      delete res.headers['date'];
      answers.push({ status: res.status, body: res.body, headers: res.headers });
    }
    expect(answers[0]!.status).toBe(200);
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
    }
    await queuedResets(1);
    await wait(100);
    const rows = await emailRows();
    expect(rows.map((row) => row.user.email)).toEqual([EMAIL]);
  });

  it('answers before it looks the email up, so a slow lookup cannot give it away', async () => {
    const user = await createUser({ email: EMAIL });
    await prisma.$transaction(async (tx) => {
      // The request for a known email will wait for this row.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id}::uuid FOR UPDATE`;
      const answer = track(forgot(EMAIL));
      await wait(300);
      expect(answer.isDone()).toBe(true);
    });
    await queuedResets(1);
  });

  it('works for the Owner too', async () => {
    await createUser({ email: 'owner@example.com', role: 'OWNER' });
    const token = await linkFor('owner@example.com');
    expect((await reset(token)).status).toBe(204);
    expect((await postLogin({ email: 'owner@example.com', password: NEW })).status).toBe(200);
  });

  it('limits each email the same way, known or not, and each address', async () => {
    await createUser({ email: EMAIL });
    const refused = [];
    for (const email of [EMAIL, 'nobody@example.com']) {
      for (let i = 0; i < FORGOT_EMAIL_LIMIT; i += 1) {
        expect((await forgot(email)).status).toBe(200);
      }
      refused.push(await forgot(` ${email.toUpperCase()}`));
    }
    expect(refused.map((res) => res.status)).toEqual([429, 429]);
    expect(refused[0]!.body).toEqual(refused[1]!.body);

    for (let i = 2 * (FORGOT_EMAIL_LIMIT + 1); i < FORGOT_IP_LIMIT; i += 1) {
      expect((await forgot(`other${i}@example.com`)).status).toBe(200);
    }
    expect((await forgot('last@example.com')).status).toBe(429);
    expect((await redis.keys('*')).join()).not.toContain('example.com');
  });
});

describe('POST /auth/password/reset', () => {
  it('sets the password, ends every session, and works once', async () => {
    const user = await createUser({ email: EMAIL });
    await postLogin({ email: EMAIL, password: PASSWORD });
    await postLogin({ email: EMAIL, password: PASSWORD });
    const token = await linkFor();
    expect(JSON.stringify([await emailRows(), await prisma.authToken.findMany()])).not.toContain(
      token,
    );

    expect((await reset(token)).status).toBe(204);
    expect(await sessionKeys()).not.toContainEqual(expect.stringContaining('auth:fam:'));
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(401);
    expect((await postLogin({ email: EMAIL, password: NEW })).status).toBe(200);
    const audit = await prisma.auditLog.findMany({ where: { action: 'PASSWORD_RESET' } });
    expect(audit).toMatchObject([{ actorType: 'TENANT', actorUserId: user.id, entityId: user.id }]);

    const again = await reset(token, 'yet another password');
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_RESET_LINK');
  });

  it('refuses unknown, expired and foreign links with the same answer', async () => {
    const owner = await ownerToken();
    const invite = await invitedTenant(owner, 'asha@example.com');
    await createUser({ email: EMAIL });
    const token = await linkFor();
    await prisma.authToken.updateMany({
      where: { type: 'PASSWORD_RESET' },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    const answers = await Promise.all(
      [token, invite.token, 'junk', 'x'.repeat(256)].map((link) => reset(link)),
    );
    for (const res of answers) {
      expect(res.status).toBe(400);
      expect(res.body).toEqual(answers[0]!.body);
    }
    expect(refuseSpy).not.toHaveBeenCalled(); // junk never reaches the outside service
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(200);
  });

  it('refuses a breached or short password, and the link still works', async () => {
    await createUser({ email: EMAIL });
    const token = await linkFor();
    expect((await reset(token, 'short')).status).toBe(400);
    refuseSpy.mockRejectedValueOnce(validationFailed([{ path: ['password'], message: 'Known' }]));
    const breached = await reset(token, 'password1234');
    expect(breached.status).toBe(400);
    expect(breached.body.error.details[0].path).toEqual(['password']);
    expect((await reset(token)).status).toBe(204);
  });

  it('ends the other reset links, including one still waiting to be sent', async () => {
    await createUser({ email: EMAIL });
    const first = await linkFor();
    const second = await linkFor();
    await forgot(EMAIL);
    await queuedResets(3);
    expect((await reset(second)).status).toBe(204);
    expect((await reset(first)).status).toBe(400);
    expect((await sendDue()).run).toMatchObject({ sent: 0 });
  });

  it('says a disabled account is disabled, and keeps the password', async () => {
    const user = await createUser({ email: EMAIL });
    const token = await linkFor();
    await prisma.user.update({ where: { id: user.id }, data: { loginEnabled: false } });
    const res = await reset(token);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LOGIN_DISABLED');
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.passwordHash).toBe(user.passwordHash);
  });

  it('lets somebody back in who had used up their login tries', async () => {
    await createUser({ email: EMAIL });
    const token = await linkFor();
    for (let i = 0; i < 11; i += 1) await postLogin({ email: EMAIL, password: 'wrong' });
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(429);
    expect((await reset(token)).status).toBe(204);
    expect((await postLogin({ email: EMAIL, password: NEW })).status).toBe(200);
  });

  it('counts tries per address, before looking at the body', async () => {
    for (let i = 0; i < LINK_IP_LIMIT; i += 1)
      expect((await post('/password/reset', {})).status).toBe(400);
    expect((await reset('junk')).status).toBe(429);
  });

  it('race: five uses of one link, and exactly one sets the password', async () => {
    await createUser({ email: EMAIL });
    const token = await linkFor();
    const passwords = [1, 2, 3, 4, 5].map((n) => `a long new password ${n}`);
    const answers = await Promise.all(passwords.map((password) => reset(token, password)));
    expect(answers.map((res) => res.status).sort()).toEqual([204, 400, 400, 400, 400]);
    const winner = passwords[answers.findIndex((res) => res.status === 204)]!;
    expect((await postLogin({ email: EMAIL, password: winner })).status).toBe(200);
  });

  it('race: a login with the old password, checked just before the reset, gets no session', async () => {
    await createUser({ email: EMAIL });
    const token = await linkFor();
    const checked = pauseAfter(vi.mocked(verifyPassword), realPassword.verifyPassword, 800);
    const login = track(postLogin({ email: EMAIL, password: PASSWORD }));
    await checked;
    expect((await reset(token)).status).toBe(204);
    expect(login.isDone()).toBe(false);
    const res = await login.promise;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await sessionKeys()).not.toContainEqual(expect.stringContaining('auth:fam:'));
  });
});

describe('PATCH /auth/me/password', () => {
  async function loggedIn() {
    await createUser({ email: EMAIL });
    const other = await postLogin({ email: EMAIL, password: PASSWORD });
    const res = await postLogin({ email: EMAIL, password: PASSWORD });
    return {
      accessToken: res.body.accessToken as string,
      cookie: getRefreshCookie(res).value,
      otherCookie: getRefreshCookie(other).value,
    };
  }
  const refresh = (cookie: string) =>
    request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `rf_rt=${cookie}`);

  it('changes it, keeps this browser logged in and logs the others out', async () => {
    const { accessToken, cookie, otherCookie } = await loggedIn();
    const body = { currentPassword: PASSWORD, newPassword: NEW };
    expect((await change(accessToken, body, cookie)).status).toBe(204);
    expect((await refresh(cookie)).status).toBe(200);
    expect((await refresh(otherCookie)).status).toBe(401);
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(401);
    expect((await postLogin({ email: EMAIL, password: NEW })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'PASSWORD_CHANGED' } })).toBe(1);
  });

  it("keeps nothing for somebody else's cookie", async () => {
    const { accessToken, cookie } = await loggedIn();
    await createUser({ email: 'asha@example.com' });
    const asha = await postLogin({ email: 'asha@example.com', password: PASSWORD });
    const theirs = getRefreshCookie(asha).value;
    const body = { currentPassword: PASSWORD, newPassword: NEW };
    expect((await change(accessToken, body, theirs)).status).toBe(204);
    expect((await refresh(cookie)).status).toBe(401);
    expect((await refresh(theirs)).status).toBe(200); // hers is untouched
  });

  it('refuses a wrong, unchanged, short or breached password at its field', async () => {
    const { accessToken, cookie } = await loggedIn();
    const cases = [
      [{ currentPassword: 'wrong', newPassword: NEW }, 'currentPassword'],
      [{ currentPassword: PASSWORD, newPassword: PASSWORD }, 'newPassword'],
      [{ currentPassword: PASSWORD, newPassword: 'short' }, 'newPassword'],
    ] as const;
    for (const [body, field] of cases) {
      const res = await change(accessToken, body, cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toEqual([field]);
    }
    refuseSpy.mockRejectedValueOnce(validationFailed([{ path: ['newPassword'], message: 'K' }]));
    const body = { currentPassword: PASSWORD, newPassword: NEW };
    expect((await change(accessToken, body, cookie)).status).toBe(400);
    expect(refuseSpy).toHaveBeenLastCalledWith(NEW, 'newPassword');
    expect((await postLogin({ email: EMAIL, password: PASSWORD })).status).toBe(200);
  });

  it('needs a login, and stops guessing after 10 tries', async () => {
    expect((await request(app).patch('/api/v1/auth/me/password').send({})).status).toBe(401);
    const { accessToken } = await loggedIn();
    for (let i = 0; i < 10; i += 1) {
      const res = await change(accessToken, { currentPassword: 'wrong', newPassword: NEW });
      expect(res.body.error.code).toBe('WRONG_PASSWORD');
    }
    const res = await change(accessToken, { currentPassword: PASSWORD, newPassword: NEW });
    expect(res.status).toBe(429);
  });

  it('ends reset links sent earlier', async () => {
    const { accessToken, cookie } = await loggedIn();
    const token = await linkFor();
    const body = { currentPassword: PASSWORD, newPassword: NEW };
    expect((await change(accessToken, body, cookie)).status).toBe(204);
    expect((await reset(token, 'the thief picks this')).status).toBe(400);
  });
});

it('an invite refuses a breached password too, and still works afterwards', async () => {
  const { token } = await invitedTenant(await ownerToken());
  refuseSpy.mockRejectedValueOnce(validationFailed([{ path: ['password'], message: 'Known' }]));
  expect((await postAccept({ token, password: 'password1234' })).status).toBe(400);
  expect((await postAccept({ token, password: NEW })).status).toBe(200);
});

it('disabling a login ends its reset links, even if it is enabled again', async () => {
  const owner = await ownerToken();
  const tenant = await invitedTenant(owner);
  await postAccept({ token: tenant.token, password: PASSWORD });
  const token = await linkFor();
  await api(owner).post(`/tenants/${tenant.tenantId}/disable-login`, {});
  await api(owner).post(`/tenants/${tenant.tenantId}/enable-login`, {});
  expect((await reset(token)).status).toBe(400);
});
