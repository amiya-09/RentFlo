import { env, type Env } from '../config/env.js';

// Sending email, behind an interface (Strategy pattern): the tenants service calls
// mailer.sendInvite(...) and never knows which implementation is behind it. Today there
// is a dev strategy that prints to the console; a Resend strategy slots in later without
// touching any caller, and tests swap in a fake (src/test/fakeMailer.ts).

export interface InviteEmail {
  to: string;
  name: string;
  link: string; // contains the one-time token: never log it outside dev
  expiresAt: Date;
}

export interface Mailer {
  sendInvite(email: InviteEmail): Promise<void>;
}

// Dev strategy: prints the invite link so you can click it locally. Refuses to exist in
// production, because there it would write live one-time tokens into the server logs.
export function createConsoleMailer(nodeEnv: Env['NODE_ENV']): Mailer {
  if (nodeEnv === 'production') {
    throw new Error('The console mailer must never run in production: it logs one-time links.');
  }
  return {
    async sendInvite({ to, name, link, expiresAt }) {
      console.info(
        `[dev mailer] Invite for ${name} <${to}> (expires ${expiresAt.toISOString()}):\n${link}`,
      );
    },
  };
}

// Picks the strategy once, at startup. Production has no provider yet, so the app refuses
// to start rather than failing on the first invite (ARCHITECTURE.md §6: build the Resend
// strategy before the first deploy).
export function createMailer(config: Pick<Env, 'NODE_ENV'>): Mailer {
  if (config.NODE_ENV === 'production') {
    throw new Error('No email provider configured: build the Resend mailer before deploying.');
  }
  return createConsoleMailer(config.NODE_ENV);
}

export const mailer: Mailer = createMailer(env);
