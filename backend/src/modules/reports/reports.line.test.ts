import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { track } from '../../test/raceHelpers.js';
import { ownerToken, wait } from '../../test/propertyHelpers.js';
import { REPORT_LINE } from './reports.controller.js';
import * as service from './reports.service.js';
import * as pdf from './reports.pdf.js';

// One report at a time, over real HTTP (piece 84). The line itself is tested in
// lib/oneAtATime.test.ts; this is about where it stands and what the caller is told.

vi.mock('./reports.service.js', { spy: true });
vi.mock('./reports.pdf.js', { spy: true });
// The same line, only with less patience.
vi.mock('../../lib/oneAtATime.js', async (original) => {
  const real = await original<typeof import('../../lib/oneAtATime.js')>();
  return {
    ...real,
    createLine: () => real.createLine({ waiting: 2, waitMs: 1_500, workMs: 800 }),
  };
});

let server: Server;
let url: string;
let headers: Record<string, string>;

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/reports/expenses?format=pdf`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  headers = { Authorization: `Bearer ${await ownerToken()}` };
});
afterEach(async () => {
  vi.mocked(pdf.renderReportPdf).mockRestore();
  await wait(50); // whoever hung up is gone
  vi.clearAllMocks();
});

const report = (signal?: AbortSignal) => fetch(url, { headers, signal: signal ?? null });
const errorOf = async (res: Response) => ((await res.json()) as { error: object }).error;
// The next report is drawn only when the test says so.
function holdNext(): () => void {
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  vi.mocked(pdf.renderReportPdf).mockImplementationOnce(async () => {
    await held;
    return Buffer.from('%PDF-held');
  });
  return letGo;
}
const drawing = () => vi.waitFor(() => expect(pdf.renderReportPdf).toHaveBeenCalled());

it('whoever waits has not touched the database', async () => {
  const letGo = holdNext();
  const first = track(report());
  await drawing();
  const transactions = vi.spyOn(prisma, '$transaction');
  const second = track(report());
  await wait(200);
  expect(second.isDone()).toBe(false);
  expect(service.buildReport).toHaveBeenCalledTimes(1);
  expect(transactions).not.toHaveBeenCalled();
  letGo();
  expect((await first.promise).status).toBe(200);
  expect((await second.promise).status).toBe(200);
  expect(service.buildReport).toHaveBeenCalledTimes(2);
});

it('while a report is drawn, no connection is taken and no lock is held', async () => {
  const letGo = holdNext();
  const first = report();
  await drawing();
  // Asked over the one connection this very question needs.
  const [inUse] = await prisma.$queryRaw<{ others: number; locks: number }[]>`
    SELECT
      (SELECT count(*)::int FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle') AS others,
      (SELECT count(*)::int FROM pg_locks
        WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND pid <> pg_backend_pid()) AS locks`;
  expect(inUse).toEqual({ others: 0, locks: 0 });
  letGo();
  expect((await first).status).toBe(200);
});

it('one too many is told so at once', async () => {
  const letGo = holdNext();
  const made = [report(), report(), report()].map(track);
  await drawing();
  await wait(100);
  const res = await report();
  expect(res.status).toBe(503);
  expect(res.headers.get('retry-after')).toBe('5');
  expect(await errorOf(res)).toEqual({
    code: 'SERVER_BUSY',
    message: 'Other reports are being made right now. Try again in a few seconds.',
  });
  expect(made.some((one) => one.isDone())).toBe(false);
  letGo();
  for (const one of made) expect((await one.promise).status).toBe(200);
});

it('somebody who hangs up leaves the line, and their report is never made', async () => {
  const letGo = holdNext();
  const first = report();
  await drawing();
  const gone = [new AbortController(), new AbortController()];
  const waiting = gone.map((one) => report(one.signal).catch(() => 'gone'));
  await wait(100);
  for (const one of gone) one.abort();
  await Promise.all(waiting);
  await wait(50);
  // Both places are free again.
  const later = [report(), report()];
  await wait(50);
  letGo();
  for (const one of [first, ...later]) expect((await one).status).toBe(200);
  expect(service.buildReport).toHaveBeenCalledTimes(3);
  expect(console.error).not.toHaveBeenCalled();
});

it('a report that hangs is given up, and the next one is made', async () => {
  holdNext(); // for ever
  const first = report();
  await drawing();
  const second = report();
  const res = await first;
  expect(res.status).toBe(503);
  expect(await errorOf(res)).toEqual({
    code: 'SERVER_BUSY',
    message: 'This report is taking too long. Try again, or choose fewer months.',
  });
  expect((await second).status).toBe(200);
});

it('a report that fails is a 500, and the next one is made', async () => {
  vi.mocked(pdf.renderReportPdf).mockRejectedValueOnce(new Error('no font'));
  const [first, second] = [report(), report()];
  expect([(await first).status, (await second).status].sort()).toEqual([200, 500]);
});

it('behind a report that hangs there is time left for a turn', () => {
  expect(REPORT_LINE.workMs).toBeLessThan(REPORT_LINE.waitMs);
});
