import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app.js';

// GHSA-27r3-jxmh-p828, fixed in body-parser 2.4.0. With 2.3.0 one request, without a login,
// stopped the API: gzip data that is complete, then more bytes. The body is read and answered
// as usual; the late bytes then fail in the finished decoder, where nobody catches the error.
// It needs a real server and socket: the rest of the body has to arrive after the answer.

const crashes: unknown[] = [];
const onCrash = (err: unknown) => crashes.push(err);

beforeEach(() => {
  crashes.length = 0;
  process.on('uncaughtException', onCrash);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.off('uncaughtException', onCrash);
  vi.mocked(console.error).mockRestore();
});

// Both places that read a body: express.json() for the API, express.raw() for the webhook.
it.each([
  ['express.json()', '/api/v1/nothing-here', 404],
  ['express.raw()', '/api/v1/webhooks/razorpay', 400], // read, then refused: no signature
])('%s survives bytes after the end of a gzip body', async (_reader, url, status) => {
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const socket = connect(port, '127.0.0.1');
  try {
    // The zero bytes end the gzip data for Node; other bytes would count as a second gzip block.
    const complete = Buffer.concat([gzipSync('{"a":1}'), Buffer.alloc(8)]);
    const late = Buffer.from('late bytes');
    socket.write(
      `POST ${url} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n` +
        `Content-Encoding: gzip\r\nContent-Length: ${complete.length + late.length}\r\n\r\n`,
    );
    socket.write(complete);
    // once() gives the event's arguments as an array; 'data' has one, a Buffer.
    const [answer] = (await once(socket, 'data')) as [Buffer];
    expect(answer.toString()).toContain(`HTTP/1.1 ${status} `);

    socket.write(late);
    const next = await fetch(`http://127.0.0.1:${port}/health`);
    expect(next.status).toBe(200);
    expect(crashes).toEqual([]);
  } finally {
    socket.destroy();
    server.close();
  }
});
