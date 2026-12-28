import { z } from 'zod';
import { mailEnv, type MailEnv } from '../config/mailEnv.js';
import { BreakerOpenError, createCircuitBreaker } from './circuitBreaker.js';
import { parseJson } from './json.js';
import { MailError } from './mailError.js';
import { currentTraceId } from './requestContext.js';

// Sending email, behind an interface (Strategy pattern): callers know Mailer and never which
// implementation is behind it. Development prints to the console, production sends through
// Resend, and tests swap in a fake (src/test/fakeMailer.ts).

export interface InviteEmail {
  to: string;
  name: string;
  link: string; // contains the one-time token: never log it outside dev
  expiresAt: Date;
}

// Plain text only: nothing a tenant typed has to be made safe for HTML, and every mail program
// turns the links into links.
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  // Sent again with the same key, the provider sends nothing (it remembers a key for 24 hours).
  idempotencyKey: string;
}

export interface Mailer {
  // An invite, sent while the Owner waits, so they see at once if it failed.
  sendInvite(email: InviteEmail): Promise<void>;
  // Everything else, sent by the worker (notifications.send.ts). Throws MailError
  // (mailError.ts), which says whether trying again can help.
  send(message: EmailMessage): Promise<{ providerMessageId: string | null }>;
}

// ── What an invite says ──

export function inviteMessage(
  { to, name, link, expiresAt }: InviteEmail,
  idempotencyKey: string,
): EmailMessage {
  return {
    to,
    idempotencyKey,
    subject: 'You have been invited to RentFlo',
    text: [
      `Hello ${name},`,
      'Your landlord has invited you to RentFlo, where you can see your rent, your receipts and your lease. Choose a password to start:',
      link,
      `The link works once, until ${expiresAt.toUTCString()}. If you got an earlier invite, this one replaces it.`,
      "If you weren't expecting this, you can ignore it.",
    ].join('\n\n'),
  };
}

// ── The console, for development ──

// Refuses to exist in production, because there it would write live one-time links into the
// server logs.
export function createConsoleMailer(nodeEnv: MailEnv['NODE_ENV']): Mailer {
  if (nodeEnv === 'production') {
    throw new Error('The console mailer must never run in production: it logs one-time links.');
  }
  return {
    async sendInvite({ to, name, link, expiresAt }) {
      console.info(
        `[dev mailer] Invite for ${name} <${to}> (expires ${expiresAt.toISOString()}):\n${link}`,
      );
    },
    async send({ to, subject, text }) {
      console.info(`[dev mailer] To ${to}: ${subject}\n${text}\n`);
      return { providerMessageId: null };
    },
  };
}

// ── Resend ──

const sentSchema = z.object({ id: z.string().min(1) });
const errorSchema = z.object({ name: z.string(), message: z.string() });

const QUOTA_ERRORS = ['daily_quota_exceeded', 'monthly_quota_exceeded'];

export interface ResendConfig {
  apiKey: string;
  from: string;
  baseUrl?: string; // the tests point these two at a local server
  timeoutMs?: number;
}

export function createResendMailer({
  apiKey,
  from,
  baseUrl = 'https://api.resend.com',
  timeoutMs = 10_000,
}: ResendConfig): Mailer {
  const breaker = createCircuitBreaker({ service: 'Resend', failures: 5, openMs: 60_000 });

  async function send({ to, subject, text, idempotencyKey }: EmailMessage) {
    // Shown next to the email in Resend's own list. Always the same for one email, also when it's
    // sent again: a changed text under the same idempotency key would be refused.
    const traceId = currentTraceId();
    const tags = traceId === null ? undefined : [{ name: 'trace_id', value: traceId }];
    let status: number;
    let body: unknown;
    let retryAfter: string | null;
    try {
      ({ status, retryAfter, body } = await breaker.run(async () => {
        const res = await fetch(`${baseUrl}/emails`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({ from, to: [to], subject, text, tags }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return {
          status: res.status,
          retryAfter: res.headers.get('retry-after'),
          body: parseJson(await res.text()),
        };
      }));
    } catch (err) {
      if (err instanceof BreakerOpenError) {
        throw new MailError('PAUSED', err.message, err.retryAfterSeconds);
      }
      const why = err instanceof Error ? err.name : 'unknown error';
      throw new MailError('UNCLEAR', `Resend didn't answer (${why})`);
    }

    if (status >= 200 && status <= 299) {
      // Accepted, whatever the body looks like: failing here would send it again.
      return { providerMessageId: sentSchema.safeParse(body).data?.id ?? null };
    }
    const error = errorSchema.safeParse(body).data;
    const name = error?.name ?? 'unknown';
    // The text changed since an earlier try with this key, so that try did reach them.
    if (status === 409 && name === 'invalid_idempotent_request') {
      return { providerMessageId: null };
    }
    const message = `Resend: HTTP ${status} ${name}: ${error?.message ?? 'no reason given'}`;
    if (status === 429) {
      const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 60;
      throw QUOTA_ERRORS.includes(name)
        ? new MailError('QUOTA', message)
        : new MailError('RATE_LIMIT', message, seconds);
    }
    if (status === 401 || status === 403) {
      throw new MailError('NOT_ALLOWED', message);
    }
    // 409: an earlier try with this key is still being handled.
    if (status >= 500 || status === 408 || status === 409) {
      throw new MailError('UNCLEAR', message);
    }
    throw new MailError('REFUSED', message);
  }

  return {
    send,
    async sendInvite(email) {
      // A key of its own each time: a re-sent invite is a new email with a new link.
      await send(inviteMessage(email, `invite-${crypto.randomUUID()}`));
    },
  };
}

// ── Choosing one ──

export function createMailer(config: MailEnv): Mailer {
  if (!config.sendsForReal) {
    return createConsoleMailer(config.NODE_ENV);
  }
  // mailEnv has checked both already; these lines tell TypeScript.
  if (config.RESEND_API_KEY === undefined || config.EMAIL_FROM === undefined) {
    throw new Error('RESEND_API_KEY and EMAIL_FROM are needed to send email.');
  }
  return createResendMailer({ apiKey: config.RESEND_API_KEY, from: config.EMAIL_FROM });
}

export const mailer: Mailer = createMailer(mailEnv);
