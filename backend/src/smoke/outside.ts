import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { fakeCloudinary } from './cloudinary.js';
import { fakeRazorpay } from './razorpay.js';

// The other companies, played by one small server on this machine (see preload.ts).

export interface SentEmail {
  to: string;
  subject: string;
  text: string;
  traceId: string | null; // the tag the app put on it (piece 80)
}

// The only password our fake Have I Been Pwned knows.
export const BREACHED_PASSWORD = 'password123456';

const emailSchema = z.object({
  from: z.string(),
  to: z.array(z.string()).length(1),
  subject: z.string(),
  text: z.string(),
  tags: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});

export async function startOutside() {
  const emails: SentEmail[] = [];
  const keysSeen = new Set<string>();
  // Hosts that accept a request and never answer it, as when they are down (group R).
  const silent = new Set<string>();
  const unexpected: string[] = []; // requests nothing here answers: the run fails on any
  const cloudinary = fakeCloudinary();
  const razorpay = fakeRazorpay();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const respond = async () => {
      const body = Buffer.concat(chunks);
      const raw = body.toString();
      const answer = (status: number, text: string | Buffer) => res.writeHead(status).end(text);
      const [, host, ...rest] = (req.url ?? '').split('/');
      const path = `/${rest.join('/')}`;
      if (silent.has(host ?? '')) return;

      if (host === 'api.resend.com' && req.method === 'POST' && path === '/emails') {
        const email = emailSchema.parse(JSON.parse(raw));
        const key = String(req.headers['idempotency-key']);
        // Like the real one: the same key again sends nothing.
        if (!keysSeen.has(key)) {
          keysSeen.add(key);
          const traceId = email.tags?.find((tag) => tag.name === 'trace_id')?.value ?? null;
          emails.push({ to: email.to[0]!, subject: email.subject, text: email.text, traceId });
        }
        return answer(200, JSON.stringify({ id: `smoke-${key}` }));
      }
      if (host === 'api.pwnedpasswords.com' && path.startsWith('/range/')) {
        const hash = createHash('sha1').update(BREACHED_PASSWORD).digest('hex').toUpperCase();
        const known = path === `/range/${hash.slice(0, 5)}`;
        return answer(200, known ? `${hash.slice(5)}:1000` : `${'0'.repeat(35)}:0`);
      }
      if (host === 'api.razorpay.com') {
        const said = razorpay.answer(req.method ?? '', path, raw);
        if (said !== null) return answer(said.status, JSON.stringify(said.body));
      }
      if (host === 'api.cloudinary.com') {
        const said = await cloudinary({
          method: req.method ?? '',
          path,
          authorization: req.headers.authorization,
          contentType: req.headers['content-type'],
          body,
        });
        if (said !== undefined) return answer(said.status, said.body);
      }
      unexpected.push(`${req.method} ${req.url}`);
      return answer(500, '{}');
    };
    req.on('end', () => {
      respond().catch((err: unknown) => {
        unexpected.push(`${req.method} ${req.url}: ${String(err)}`);
        res.writeHead(500).end('{}');
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    emails,
    razorpay,
    silent,
    unexpected,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
