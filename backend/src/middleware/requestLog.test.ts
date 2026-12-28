import express, { Router } from 'express';
import request from 'supertest';
import { beforeEach, expect, it, vi } from 'vitest';
import { app } from '../app.js';
import { requestContext } from '../lib/requestContext.js';
import { tagLogs } from '../lib/tagLogs.js';
import { errorHandler } from './errorHandler.js';
import { requestLog } from './requestLog.js';

// A small app, because the real one doesn't write these lines in tests.
const router = Router();
router.get('/', (_req, res) => void res.json([]));
router.get('/:id/void', (req, res) => {
  req.auth = { userId: 'someone', role: 'OWNER' };
  console.warn('from the middle of it');
  res.status(204).end();
});
router.get('/:id/refused', () => {
  throw Object.assign(new Error('no'), { status: 409, expose: true });
});
router.post('/late', express.json(), async (_req, res) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log('after the body and a wait');
  res.json({});
});
const small = express()
  .use(requestContext, requestLog)
  .use('/api/v1/invoices', router)
  .get('/health', (_req, res) => void res.json({}))
  .use(errorHandler);

let lines: string[];

beforeEach(() => {
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' ')));
  }
  tagLogs();
});

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}';
const logged = (count: number) => vi.waitFor(() => expect(lines).toHaveLength(count));

it('writes one line per request, tagged with the id the answer carries', async () => {
  const res = await request(small).get('/api/v1/invoices/9f3c/void?search=asha%40example.com');
  await logged(2);
  const id = res.headers['x-request-id'];
  expect(id).toMatch(new RegExp(`^${UUID}$`));
  expect(lines[0]).toBe(`[${id}] from the middle of it`);
  expect(lines[1]).toMatch(
    new RegExp(`^\\[${id}\\] GET /api/v1/invoices/:id/void 204 \\d+ ms OWNER$`),
  );
});

it('names the route when it refused, and holds nothing the caller typed', async () => {
  await request(small).get('/api/v1/invoices/asha@example.com/refused');
  await request(small).get('/api/v1/people/asha@example.com?phone=9876543210');
  await request(small).get('/api/v1/invoices?search=asha');
  await logged(3);
  expect(lines[0]).toMatch(/ GET \/api\/v1\/invoices\/:id\/refused 409 \d+ ms nobody$/);
  expect(lines[1]).toMatch(/ GET no route 404 \d+ ms nobody$/);
  expect(lines[2]).toMatch(/ GET \/api\/v1\/invoices 200 \d+ ms nobody$/);
  expect(lines.join('\n')).not.toMatch(/asha|9876543210/);
});

it('keeps two requests at the same time apart, across a body and a wait', async () => {
  const send = () => request(small).post('/api/v1/invoices/late').send({ a: 1 });
  const answers = await Promise.all([send(), send(), send()]);
  await logged(6);
  for (const res of answers) {
    const id = res.headers['x-request-id'];
    expect(lines.filter((line) => line.startsWith(`[${id}]`))).toHaveLength(2);
  }
});

it('says nothing about health checks that are fine, and marks nothing outside a request', async () => {
  await request(small).get('/health');
  console.log('outside');
  await request(small).get('/api/v1/invoices');
  await logged(2);
  expect(lines[0]).toBe('outside');
});

it('makes the id itself: one sent by the caller is neither used nor logged', async () => {
  const theirs = '11111111-2222-4333-8444-555555555555';
  const send = (to: typeof small) =>
    request(to).get('/api/v1/invoices').set('X-Request-Id', theirs);
  const [res, real] = [await send(small), await send(app)];
  await logged(1);
  for (const { headers } of [res, real]) {
    expect(headers['x-request-id']).toMatch(new RegExp(`^${UUID}$`));
    expect(headers['x-request-id']).not.toBe(theirs);
  }
  expect(lines.join('\n')).not.toContain(theirs);
});
