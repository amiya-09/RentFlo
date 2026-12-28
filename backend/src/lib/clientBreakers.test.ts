import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLocalServer, type LocalAnswer } from '../test/localServer.js';
import { GatewayPausedError } from './AppError.js';
import { createCircuitBreaker } from './circuitBreaker.js';
import { createCloudinaryStore } from './cloudinary.js';
import { createResendMailer } from './mailer.js';
import { createRazorpayGateway } from './razorpay.js';

// Each outside client with its circuit breaker (piece 81), against a server on this machine.
// setup.ts fakes the breached-password check for every test; here it's the real one.
const { isBreachedPassword } =
  await vi.importActual<typeof import('./breachedPassword.js')>('./breachedPassword.js');

const server = await startLocalServer();
const { baseUrl } = server;
afterAll(() => server.close());

beforeEach(() => {
  server.seen.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

const TIMEOUT = { baseUrl, timeoutMs: 60 };
const errorOf = (work: Promise<unknown>) => work.then(() => null).catch((err: unknown) => err);

const clients = {
  Razorpay: () => {
    const gateway = createRazorpayGateway({ keyId: 'a', keySecret: 'b', ...TIMEOUT });
    return () => errorOf(gateway.fetchOrderPayments('order_1'));
  },
  Cloudinary: () => {
    const store = createCloudinaryStore({
      cloudName: 'c',
      apiKey: 'a',
      apiSecret: 'b',
      ...TIMEOUT,
    });
    return () => errorOf(store.findUpload('one'));
  },
  Resend: () => {
    const mailer = createResendMailer({ apiKey: 'a', from: 'a@example.com', ...TIMEOUT });
    const email = { to: 'b@example.com', subject: 's', text: 't', idempotencyKey: 'k' };
    return () => errorOf(mailer.send(email));
  },
};

describe.each(Object.entries(clients))('%s', (name, create) => {
  const isPaused = (err: unknown) =>
    name === 'Resend'
      ? expect(err).toMatchObject({ kind: 'PAUSED', retryAfterSeconds: 60 })
      : (expect(err).toBeInstanceOf(GatewayPausedError),
        expect(err).toMatchObject({ retryAfterSeconds: 30, statusCode: 503 }));

  it.each<[string, LocalAnswer]>([
    ['no answer', { never: true }],
    ['a 500', { status: 500 }],
    ['a 503', { status: 503 }],
  ])('five times %s, and it is left alone', async (_what, answer) => {
    const call = create();
    server.reply(answer);
    for (let i = 0; i < 5; i += 1) await call();
    expect(server.seen).toHaveLength(5);
    isPaused(await call());
    expect(server.seen).toHaveLength(5);
  });

  it.each([400, 401, 403, 404, 409, 420, 422, 429])(
    'HTTP %i is an answer, however often it comes',
    async (status) => {
      const call = create();
      server.reply({ status });
      for (let i = 0; i < 12; i += 1) await call();
      expect(server.seen).toHaveLength(12);
    },
  );
});

it('a breached-password check is skipped after three failures, and the password accepted', async () => {
  const breaker = createCircuitBreaker({ service: 'Test', failures: 3, openMs: 60_000 });
  const check = () => isBreachedPassword('correct horse', { ...TIMEOUT, breaker });
  server.reply({ status: 503 });
  for (let i = 0; i < 6; i += 1) expect(await check()).toBe(false);
  expect(server.seen).toHaveLength(3);
});
