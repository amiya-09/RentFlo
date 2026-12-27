import { z } from 'zod';
import { loadEnv } from './coreEnv.js';

// What sending email needs. In its own file because both processes load it: the API sends
// invites itself, and the worker sends everything else. The worker must never load env.ts.

// Where the frontend lives: every emailed link points here. The default is the Vite dev server.
// In production it must be set, and be https: an http link would send a one-time token over an
// unencrypted connection. (The default is http, so forgetting it in production fails too.)
export const appUrlSchema = z.url().default('http://localhost:5173');

// `RESEND_API_KEY=` in a .env file is an empty string, which means "not set".
const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

export const mailEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_URL: appUrlSchema,
    RESEND_API_KEY: optional,
    // "RentFlo <no-reply@example.com>": the domain must be one verified at Resend.
    EMAIL_FROM: optional,
    // Development prints every email to the console, even with a key set, because a dev database
    // is full of made-up addresses that may belong to somebody. Only "true" sends for real.
    // Production always sends, and tests never do, whatever this says.
    SEND_REAL_EMAILS: z.enum(['true', 'false', '']).default('false'),
  })
  .transform((config) => ({
    ...config,
    sendsForReal:
      config.NODE_ENV === 'production' ||
      (config.NODE_ENV === 'development' && config.SEND_REAL_EMAILS === 'true'),
  }))
  .superRefine((config, ctx) => {
    if (config.NODE_ENV === 'production' && !config.APP_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_URL'],
        message: 'APP_URL must be an https:// URL in production',
      });
    }
    for (const name of ['RESEND_API_KEY', 'EMAIL_FROM'] as const) {
      if (config.sendsForReal && config[name] === undefined) {
        ctx.addIssue({ code: 'custom', path: [name], message: `${name} is needed to send email` });
      }
    }
  });

export type MailEnv = z.infer<typeof mailEnvSchema>;

export const mailEnv = loadEnv(mailEnvSchema);
