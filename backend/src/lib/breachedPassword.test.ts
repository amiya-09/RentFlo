import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { startLocalServer } from '../test/localServer.js';
import { isBreachedPassword } from './breachedPassword.js';

// SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8.
const ENDING = '1E4C9B93F3F0682250B6CF8331B7EE68FD8';

let hibp: Awaited<ReturnType<typeof startLocalServer>>;
beforeAll(async () => {
  hibp = await startLocalServer();
});
afterAll(() => hibp.close());
beforeEach(() => {
  hibp.seen.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const check = () => isBreachedPassword('password', { baseUrl: hibp.baseUrl, timeoutMs: 100 });

it('finds a breached password, sending only the first 5 characters of its hash', async () => {
  hibp.reply({ body: `0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n${ENDING}:9659365` });
  expect(await check()).toBe(true);
  expect(hibp.seen).toHaveLength(1);
  expect(hibp.seen[0]!.url).toBe('/range/5BAA6');
  expect(hibp.seen[0]!.headers['add-padding']).toBe('true');
  expect(JSON.stringify(hibp.seen)).not.toContain(ENDING);
});

it('accepts one that is missing from the list, or only there as padding', async () => {
  hibp.reply({ body: '0018A45C4D1DEF81644B54AB7F969B88D65:3' });
  expect(await check()).toBe(false);
  hibp.reply({ body: `${ENDING}:0` });
  expect(await check()).toBe(false);
});

it.each([
  ['an error', { status: 503 }],
  ['no answer', { never: true }],
] as const)('accepts the password on %s, and logs it without the password', async (_n, answer) => {
  hibp.reply(answer);
  expect(await check()).toBe(false);
  expect(console.warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('"password"');
});
