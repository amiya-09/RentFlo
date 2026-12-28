import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { withTraceId } from '../../lib/requestContext.js';
import { freshOwner, moneyWorld } from '../../test/analyticsHelpers.js';
import { startLocalServer } from '../../test/localServer.js';
import { api } from '../../test/propertyHelpers.js';

// One id from the request, through the queue and the worker, to the email (piece 80). The real
// Resend client, against a server on this machine.

const resend = vi.hoisted(() => ({ baseUrl: '' }));
vi.mock('../../lib/mailer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/mailer.js')>();
  const mailer = () =>
    real.createResendMailer({ apiKey: 'made-up', from: 'a@example.com', baseUrl: resend.baseUrl });
  return { ...real, mailer: { send: (m: never) => mailer().send(m), sendInvite: async () => {} } };
});
const { sendWaitingEmails } = await import('./notifications.send.js');

const server = await startLocalServer();
resend.baseUrl = server.baseUrl;
afterAll(() => server.close());

const JOB = '11111111-2222-4333-8444-555555555555';
const soon = () => new Date(Date.now() + 60_000);
let world: Awaited<ReturnType<typeof moneyWorld>>;

beforeEach(async () => {
  world = await moneyWorld();
  server.seen.length = 0;
  server.reply({ status: 200, body: { id: 'resend-1' } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

async function payRent(): Promise<string> {
  const invoice = await world.rent('2026-12');
  const res = await api(await freshOwner()).post(`/invoices/${invoice}/payments`, {
    method: 'CASH',
    amountPaise: 100_000,
    paidOn: '2026-12-01',
    payerTenantId: world.priya,
    requestId: JOB,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.headers['x-request-id']!;
}

const receipt = () =>
  prisma.notificationLog.findFirstOrThrow({ where: { type: 'PAYMENT_RECEIVED' } });
const sent = () => server.seen.map(({ body }) => JSON.parse(body));

it('the email keeps the id of the request that caused it, not of the run that sends it', async () => {
  const traceId = await payRent();
  expect((await receipt()).traceId).toBe(traceId);

  await withTraceId(JOB, () => sendWaitingEmails(soon()));
  expect((await receipt()).status).toBe('SENT');
  expect(sent()).toHaveLength(1);
  expect(sent()[0].tags).toEqual([{ name: 'trace_id', value: traceId }]);
});

it('sent again after a failure, it is the same email with the same id', async () => {
  await payRent();
  server.reply({ status: 500 });
  await withTraceId(JOB, () => sendWaitingEmails(soon()));
  server.reply({ status: 200, body: { id: 'resend-1' } });
  await sendWaitingEmails(new Date(Date.now() + 60 * 60_000));
  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toEqual(sent()[0]);
});

it('an email queued before there were ids goes out without one', async () => {
  await payRent();
  await prisma.notificationLog.updateMany({ data: { traceId: null } });
  await withTraceId(JOB, () => sendWaitingEmails(soon()));
  expect((await receipt()).status).toBe('SENT');
  expect(sent()[0]).not.toHaveProperty('tags');
});
