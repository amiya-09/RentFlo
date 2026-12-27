import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';

// The other companies, played by one small server on this machine (see preload.ts).

export interface SentEmail {
  to: string;
  subject: string;
  text: string;
}

// The only password our fake Have I Been Pwned knows.
export const BREACHED_PASSWORD = 'password123456';

const emailSchema = z.object({
  from: z.string(),
  to: z.array(z.string()).length(1),
  subject: z.string(),
  text: z.string(),
});

export async function startOutside() {
  const emails: SentEmail[] = [];
  const keysSeen = new Set<string>();
  const unexpected: string[] = []; // requests nothing here answers: the run fails on any

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const answer = (status: number, body: string) => res.writeHead(status).end(body);
      const [, host, ...rest] = (req.url ?? '').split('/');
      const path = `/${rest.join('/')}`;

      if (host === 'api.resend.com' && req.method === 'POST' && path === '/emails') {
        const email = emailSchema.parse(JSON.parse(raw));
        const key = String(req.headers['idempotency-key']);
        // Like the real one: the same key again sends nothing.
        if (!keysSeen.has(key)) {
          keysSeen.add(key);
          emails.push({ to: email.to[0]!, subject: email.subject, text: email.text });
        }
        return answer(200, JSON.stringify({ id: `smoke-${key}` }));
      }
      if (host === 'api.pwnedpasswords.com' && path.startsWith('/range/')) {
        const hash = createHash('sha1').update(BREACHED_PASSWORD).digest('hex').toUpperCase();
        const known = path === `/range/${hash.slice(0, 5)}`;
        return answer(200, known ? `${hash.slice(5)}:1000` : `${'0'.repeat(35)}:0`);
      }
      unexpected.push(`${req.method} ${req.url}`);
      return answer(500, '{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    emails,
    unexpected,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
