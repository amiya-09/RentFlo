import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mailEnvSchema } from '../config/mailEnv.js';
import { startLocalServer } from '../test/localServer.js';
import { createConsoleMailer, createMailer, createResendMailer } from './mailer.js';

// The Resend client against a local server, and which mailer each environment gets.

let resend: Awaited<ReturnType<typeof startLocalServer>>;
beforeAll(async () => {
  resend = await startLocalServer();
});
afterAll(() => resend.close());
beforeEach(() => {
  resend.seen.length = 0;
});

const MESSAGE = { to: 'priya@example.com', subject: 'Hi', text: 'Hello', idempotencyKey: 'row-1' };

function client(timeoutMs = 1000) {
  const from = 'RentFlo <no-reply@example.com>';
  return createResendMailer({ apiKey: 're_secret', from, baseUrl: resend.baseUrl, timeoutMs });
}

describe('the Resend mailer', () => {
  it('posts the email with its key and returns the id', async () => {
    resend.reply({ body: { id: 'email-1' } });
    expect(await client().send(MESSAGE)).toEqual({ providerMessageId: 'email-1' });
    const [request] = resend.seen;
    expect(request).toMatchObject({ method: 'POST', url: '/emails' });
    expect(request!.headers).toMatchObject({
      authorization: 'Bearer re_secret',
      'idempotency-key': 'row-1',
    });
    expect(JSON.parse(request!.body)).toEqual({
      from: 'RentFlo <no-reply@example.com>',
      to: ['priya@example.com'],
      subject: 'Hi',
      text: 'Hello',
    });
  });

  it('counts an accepted email as sent, whatever the answer looks like', async () => {
    resend.reply({ body: '<html>ok</html>' });
    expect(await client().send(MESSAGE)).toEqual({ providerMessageId: null });
  });

  it('counts "same key, other text" as sent: an earlier try got through', async () => {
    resend.reply({ status: 409, body: { name: 'invalid_idempotent_request', message: 'x' } });
    expect(await client().send(MESSAGE)).toEqual({ providerMessageId: null });
  });

  it.each([
    [429, 'daily_quota_exceeded', 'QUOTA', null],
    [429, 'monthly_quota_exceeded', 'QUOTA', null],
    [429, 'rate_limit_exceeded', 'RATE_LIMIT', 7],
    [401, 'missing_api_key', 'NOT_ALLOWED', null],
    [403, 'validation_error', 'NOT_ALLOWED', null],
    [409, 'concurrent_idempotent_requests', 'UNCLEAR', null],
    [500, 'internal_server_error', 'UNCLEAR', null],
    [422, 'validation_error', 'REFUSED', null],
  ])('HTTP %i %s → %s', async (status, name, kind, retryAfterSeconds) => {
    resend.reply({ status, body: { name, message: 'why' }, headers: { 'retry-after': '7' } });
    await expect(client().send(MESSAGE)).rejects.toMatchObject({ kind, retryAfterSeconds });
  });

  it('reports no answer as unclear', async () => {
    resend.reply({ never: true });
    await expect(client(50).send(MESSAGE)).rejects.toMatchObject({ kind: 'UNCLEAR' });
  });

  it('sends an invite with its link, under a new key each time', async () => {
    resend.reply({ body: { id: 'x' } });
    const invite = {
      to: 'priya@example.com',
      name: 'Priya',
      link: 'https://app.example.com/accept-invite#token=abc',
      expiresAt: new Date('2026-12-30T00:00:00Z'),
    };
    await client().sendInvite(invite);
    await client().sendInvite(invite);
    expect(JSON.parse(resend.seen[0]!.body).text).toContain(invite.link);
    const keys = resend.seen.map((request) => request.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(2);
  });
});

describe('which mailer', () => {
  const KEY = { RESEND_API_KEY: 're_secret', EMAIL_FROM: 'a@example.com' };
  const HTTPS = { APP_URL: 'https://app.example.com' };

  it.each([
    ['development, with a key', { NODE_ENV: 'development', ...KEY }, false],
    [
      'development, switched on',
      { NODE_ENV: 'development', ...KEY, SEND_REAL_EMAILS: 'true' },
      true,
    ],
    ['tests, even switched on', { NODE_ENV: 'test', ...KEY, SEND_REAL_EMAILS: 'true' }, false],
    ['production', { NODE_ENV: 'production', ...KEY, ...HTTPS }, true],
    [
      'production, switched "off"',
      { NODE_ENV: 'production', ...KEY, ...HTTPS, SEND_REAL_EMAILS: 'false' },
      true,
    ],
  ])('%s', async (_name, env, real) => {
    const config = mailEnvSchema.parse(env);
    expect(config.sendsForReal).toBe(real);
    if (!real) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      await createMailer(config).send(MESSAGE);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('priya@example.com'));
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['no key', { NODE_ENV: 'production', EMAIL_FROM: 'a@example.com', ...HTTPS }],
    ['an empty key', { NODE_ENV: 'production', ...KEY, RESEND_API_KEY: '', ...HTTPS }],
    ['no sender', { NODE_ENV: 'production', RESEND_API_KEY: 're_x', ...HTTPS }],
    ['http links', { NODE_ENV: 'production', ...KEY, APP_URL: 'http://app.example.com' }],
    ['switched on without a key', { NODE_ENV: 'development', SEND_REAL_EMAILS: 'true' }],
  ])('refuses to start with %s', (_name, env) => {
    expect(mailEnvSchema.safeParse(env).success).toBe(false);
  });

  it('never makes a console mailer in production', () => {
    expect(() => createConsoleMailer('production')).toThrow('must never run in production');
  });
});
