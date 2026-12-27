import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

// A small HTTP server on this machine, standing in for another company's, so a client's fetch,
// headers and timeout are the real thing and nothing leaves the machine.

export interface SeenRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface LocalAnswer {
  status?: number;
  body?: unknown; // a string is sent as it is, anything else as JSON
  headers?: Record<string, string>;
  never?: true; // no answer at all
}

export async function startLocalServer() {
  const seen: SeenRequest[] = [];
  let answer: LocalAnswer = {};
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (answer.never) return;
      res.writeHead(answer.status ?? 200, answer.headers);
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    reply(next: LocalAnswer) {
      answer = next;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
