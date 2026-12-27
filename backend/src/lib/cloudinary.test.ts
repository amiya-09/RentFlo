import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLocalServer } from '../test/localServer.js';
import { createCloudinaryStore, signParams, type FileStore } from './cloudinary.js';

// The Cloudinary client against a local server: real fetch, real headers, nothing leaves the
// machine.

const NOW = new Date('2026-12-27T10:00:00.900Z');
const SECONDS = '1798365600'; // NOW, as Cloudinary counts
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let server: Awaited<ReturnType<typeof startLocalServer>>;
let store: FileStore;
beforeAll(async () => {
  server = await startLocalServer();
  store = createCloudinaryStore({
    cloudName: 'my-cloud',
    apiKey: 'my-key',
    apiSecret: 'my-secret',
    baseUrl: server.baseUrl,
    timeoutMs: 200,
  });
});
afterAll(() => server.close());
beforeEach(() => {
  server.seen.length = 0;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('signing', () => {
  it('hashes the parameters by name, joined, with the secret at the end', () => {
    expect(signParams({ timestamp: '1', public_id: 'a/b' }, 'abcd')).toBe(
      sha256('public_id=a/b&timestamp=1abcd'),
    );
  });

  it('an upload fixes the name, the folder, the formats and the privacy', () => {
    const { url, fields } = store.signUpload({ publicId: 'rentflo/x/1', formats: ['jpg', 'png'] });
    expect(url).toBe(`${server.baseUrl}/my-cloud/image/upload`);
    expect(fields).toEqual({
      public_id: 'rentflo/x/1',
      allowed_formats: 'jpg,png',
      type: 'authenticated',
      overwrite: 'false',
      timestamp: SECONDS,
      api_key: 'my-key',
      signature: sha256(
        `allowed_formats=jpg,png&overwrite=false&public_id=rentflo/x/1&timestamp=${SECONDS}&type=authenticatedmy-secret`,
      ),
    });
    expect(JSON.stringify(fields)).not.toContain('my-secret');
  });

  it('a download link names one file and when it stops working', () => {
    const link = new URL(
      store.downloadLink(
        { publicId: 'rentflo/x/1', format: 'pdf' },
        new Date(NOW.getTime() + 300_000),
      ),
    );
    expect(link.origin + link.pathname).toBe(`${server.baseUrl}/my-cloud/image/download`);
    expect(Object.fromEntries(link.searchParams)).toEqual({
      public_id: 'rentflo/x/1',
      format: 'pdf',
      type: 'authenticated',
      expires_at: String(Number(SECONDS) + 300),
      timestamp: SECONDS,
      api_key: 'my-key',
      signature: sha256(
        `expires_at=${Number(SECONDS) + 300}&format=pdf&public_id=rentflo/x/1&timestamp=${SECONDS}&type=authenticatedmy-secret`,
      ),
    });
    expect(server.seen).toEqual([]); // made here, without asking
  });
});

describe('findUpload', () => {
  it('answers what Cloudinary says about the file, with our key and none of the rest', async () => {
    server.reply({ body: { format: 'pdf', bytes: 1234, type: 'authenticated', secure_url: 'x' } });
    expect(await store.findUpload('rentflo/x/1')).toEqual({ format: 'pdf', bytes: 1234 });
    const [request] = server.seen;
    expect(request).toMatchObject({
      method: 'GET',
      url: '/my-cloud/resources/image/authenticated/rentflo/x/1',
    });
    expect(request!.headers.authorization).toBe(
      `Basic ${Buffer.from('my-key:my-secret').toString('base64')}`,
    );
  });

  it('a file that never arrived is null', async () => {
    server.reply({ status: 404, body: { error: { message: 'Resource not found' } } });
    expect(await store.findUpload('rentflo/x/1')).toBeNull();
  });

  it.each([420, 429])('HTTP %i: busy, until the moment they name', async (status) => {
    const reset = new Date(NOW.getTime() + 20 * 60_000).toUTCString();
    server.reply({ status, headers: { 'X-FeatureRateLimit-Reset': reset } });
    await expect(store.findUpload('a')).rejects.toMatchObject({
      statusCode: 503,
      code: 'GATEWAY_BUSY',
      retryAfterSeconds: 1200,
      message: expect.stringContaining('file storage'),
    });
    server.reply({ status });
    await expect(store.findUpload('a')).rejects.toMatchObject({ retryAfterSeconds: 60 });
    server.reply({
      status,
      headers: { 'X-FeatureRateLimit-Reset': 'Fri, 01 Jan 2100 00:00:00 GMT' },
    });
    await expect(store.findUpload('a')).rejects.toMatchObject({ retryAfterSeconds: 3600 });
  });

  it('no answer, or their own trouble: try again', async () => {
    for (const answer of [{ status: 500 }, { never: true as const }]) {
      server.reply(answer);
      await expect(store.findUpload('a')).rejects.toMatchObject({
        statusCode: 502,
        code: 'GATEWAY_ERROR',
        message: "The file storage didn't answer. Try again in a minute.",
      });
    }
  });

  it('wrong keys, or an answer we cannot read, is our bug and not an answer to the user', async () => {
    for (const answer of [
      { status: 401, body: { error: { message: 'Invalid credentials' } } },
      { status: 200, body: { format: 'pdf' } },
      { status: 200, body: 'not json' },
    ]) {
      server.reply(answer);
      const error = await store.findUpload('a').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('statusCode');
      expect(String(error)).not.toContain('my-secret');
    }
  });
});

it('without an account, everything says so and nothing is asked', async () => {
  const none = createCloudinaryStore(null);
  expect(none.ready).toBe(false);
  const notSetUp = expect.objectContaining({ statusCode: 503, code: 'FILES_NOT_SET_UP' });
  expect(() => none.signUpload({ publicId: 'a', formats: ['jpg'] })).toThrow(notSetUp);
  expect(() => none.downloadLink({ publicId: 'a', format: 'jpg' }, NOW)).toThrow(notSetUp);
  expect(() => none.findUpload('a')).toThrow(notSetUp);
});
