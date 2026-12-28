import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { redis } from '../lib/redis.js';
import { freshOwner } from '../test/analyticsHelpers.js';
import { portalWorld, tokenOf, type PortalWorld } from '../test/portalHelpers.js';
import { api } from '../test/propertyHelpers.js';
import {
  GATEWAY_CHECK_LIMIT,
  OWNER_UPLOAD_LIMIT,
  PDF_LIMIT,
  REPORT_LIMIT,
  TENANT_UPLOAD_LIMIT,
} from './limitPerUser.js';

// Every route with a limit per person (piece 82). The ids don't exist, so what is allowed ends in a
// 404 or a 400: only whether it was allowed matters here.

let world: PortalWorld;
let owner: ReturnType<typeof api>;
let priya: ReturnType<typeof api>;
let arjun: ReturnType<typeof api>;

beforeEach(async () => {
  world = await portalWorld();
  owner = api(await freshOwner());
  priya = api(await tokenOf(world.priya));
  arjun = api(await tokenOf(world.arjun));
});

type Call = () => ReturnType<ReturnType<typeof api>['get']>;
const id = randomUUID();

async function use(calls: Call[], times: number): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    const { status } = await calls[i % calls.length]!();
    expect(status, `call ${i + 1}`).not.toBe(429);
  }
}

async function expectRefused(call: Call, what: string, windowSeconds: number): Promise<void> {
  const res = await call();
  expect(res.status).toBe(429);
  expect(res.body.error).toEqual({
    code: 'RATE_LIMITED',
    message: `You've ${what}. Please try again later.`,
  });
  const wait = Number(res.headers['retry-after']);
  expect(wait).toBeGreaterThan(0);
  expect(wait).toBeLessThanOrEqual(windowSeconds);
}

it('PDFs: 30 a minute, whichever they are, and each person for themselves', async () => {
  const mine = ['/me/invoices/X/pdf', '/me/payments/X/receipt', '/me/leases/X/agreement'];
  const theirs = ['/invoices/X/pdf', '/payments/X/receipt', '/leases/X/agreement'];
  const gets = (who: typeof owner, paths: string[]): Call[] =>
    paths.map((path) => () => who.get(path.replace('X', id)));
  await use(gets(priya, mine), PDF_LIMIT);
  for (const call of gets(priya, mine)) await expectRefused(call, 'opened a lot of PDFs', 60);
  await use(gets(arjun, mine), 3); // a roommate
  await use(gets(owner, theirs), PDF_LIMIT);
  for (const call of gets(owner, theirs)) await expectRefused(call, 'opened a lot of PDFs', 60);
  expect((await owner.get('/invoices')).status).toBe(200); // the rest of the app goes on
});

it('reports: 10 a minute, in any format', async () => {
  const report = (format: string) => () => owner.get(`/reports/tenants?format=${format}`);
  await use([report('pdf'), report('xlsx')], REPORT_LIMIT);
  await expectRefused(report('pdf'), 'made a lot of reports', 60);
});

it('checking with Razorpay: 30 in 5 minutes, payments and refunds together', async () => {
  const calls = ['/payments', '/razorpay-refunds'].map(
    (path) => () => owner.post(`${path}/${id}/check`, {}),
  );
  await use(calls, GATEWAY_CHECK_LIMIT);
  for (const call of calls) await expectRefused(call, 'checked with Razorpay many times', 300);
});

it('saving uploads: 20 an hour for a tenant, 100 for the Owner', async () => {
  const photo = (who: typeof priya) => () => who.post(`/me/maintenance/${id}/attachments`, {});
  await use([photo(priya)], TENANT_UPLOAD_LIMIT);
  await expectRefused(photo(priya), 'added a lot of files', 3600);
  await use([photo(arjun)], 1);
  const document = () => owner.post('/documents', {});
  await use([document], OWNER_UPLOAD_LIMIT);
  await expectRefused(document, 'added a lot of files', 3600);
});

it('without Redis they let everything through, and say so in the log', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(redis, 'multi').mockImplementation(() => {
    throw new Error('Command timed out');
  });
  const res = await owner.get('/reports/tenants?format=xlsx');
  expect(res.status).toBe(200);
  expect(logged).toHaveBeenCalledWith('Went ahead without the report limit:', 'Command timed out');
});
