import { z } from 'zod';
import { coreEnvSchema, loadEnv } from './coreEnv.js';

// The API's variables: the core ones every process needs (coreEnv.ts: NODE_ENV,
// DATABASE_URL, REDIS_URL) plus the web server's own. `.extend` adds keys to an object
// schema; the refine below then checks across them.
export const envSchema = coreEnvSchema
  .extend({
    // Env vars are always strings, so coerce turns "4000" into the number 4000.
    PORT: z.coerce.number().int().positive().default(4000),
    // "http://a.com,http://b.com" -> ["http://a.com", "http://b.com"]
    CORS_ORIGIN: z
      .string()
      .min(1)
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.url()).min(1)),
    // HS256 signing key for access tokens. 32+ chars so the key has at least 256 bits,
    // matching the hash size; a short key would make the signature easier to brute-force.
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    // How many reverse proxies (load balancer, CDN) sit in front of the API. Express then
    // reads the client IP that many hops from the right of X-Forwarded-For. A number, not
    // `true`: `true` trusts the leftmost entry, which the client writes itself, so anyone
    // could fake a new IP per request and dodge the per-IP rate limit. "true" fails here.
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    // Where the frontend lives; emailed links (invites, later password resets) point here.
    // The default is the Vite dev server. In production it must be set, and be https: an
    // http link would send the one-time token over an unencrypted connection. (The default
    // is http, so forgetting to set it in production also fails here.)
    APP_URL: z.url().default('http://localhost:5173'),
    // Proves a webhook came from Razorpay (piece 32b). Required, because with an empty secret
    // anybody could sign a message saying a payment was captured. Here and not in
    // razorpayEnv.ts, which the worker also loads: only the API receives webhooks.
    RAZORPAY_WEBHOOK_SECRET: z
      .string()
      .min(32, 'RAZORPAY_WEBHOOK_SECRET must be at least 32 characters'),
  })
  .refine((e) => e.NODE_ENV !== 'production' || e.APP_URL.startsWith('https://'), {
    message: 'APP_URL must be an https:// URL in production',
    path: ['APP_URL'],
  });

// The type of the validated config, derived from the schema so the two never drift.
export type Env = z.infer<typeof envSchema>;

export const env = loadEnv(envSchema);
