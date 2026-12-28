import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cloudinaryEnv } from '../config/cloudinaryEnv.js';
import { AppError, GatewayBusyError, GatewayError, GatewayPausedError } from './AppError.js';
import { BreakerOpenError, createCircuitBreaker } from './circuitBreaker.js';
import { parseJson } from './json.js';

// The only file that talks to Cloudinary (group G, ARCHITECTURE §5 "Documents"), behind an
// interface like the payment gateway. The files never pass through our server: the browser
// uploads straight to Cloudinary with a signature we made, and downloads with a link we signed.
//
// Every file is stored as `authenticated`: neither the file nor a resized copy of it opens
// without a signature, so knowing its name isn't enough.
//
// Never call findUpload inside a transaction: a lock would be held for as long as they take.

// What the browser posts, as a form: every field as it is, then the file as `file`.
export interface UploadTicket {
  url: string;
  fields: Record<string, string>;
}

// A file as Cloudinary itself reports it, whatever the browser claimed.
export interface StoredUpload {
  format: string; // 'jpg', 'pdf', …: read from the content, not from the name
  bytes: number;
}

export interface FileStore {
  // False until the three CLOUDINARY_ variables are set. The methods below then throw a 503.
  ready: boolean;
  // Lets the browser upload one file, under this name and only in these formats, for an hour.
  signUpload(upload: { publicId: string; formats: readonly string[] }): UploadTicket;
  // null: no file has arrived under this name.
  findUpload(publicId: string): Promise<StoredUpload | null>;
  // A link that opens the file until `expiresAt`. Made here, without asking Cloudinary.
  downloadLink(file: { publicId: string; format: string }, expiresAt: Date): string;
}

// Cloudinary's signature: the parameters by name, joined like a query string but not encoded,
// then the secret, hashed. Changing any of them, or adding one, makes another signature.
export function signParams(params: Record<string, string>, apiSecret: string): string {
  const text = Object.entries(params)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  return createHash('sha256')
    .update(text + apiSecret)
    .digest('hex');
}

const resourceSchema = z.object({ format: z.string(), bytes: z.number().int() });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });

// PDFs too: Cloudinary keeps them with the images, which is what lets it tell us their format.
const RESOURCE_TYPE = 'image';
const DELIVERY_TYPE = 'authenticated';

const DEFAULT_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 60 * 60;

// Their limit resets at a moment they name, up to an hour away.
function retryAfterOf(resetAt: string | null): number {
  const seconds = Math.ceil((Date.parse(resetAt ?? '') - Date.now()) / 1000);
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : DEFAULT_RETRY_AFTER_SECONDS;
}

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  baseUrl?: string; // the tests point these two at a local server
  timeoutMs?: number;
}

function notSetUp(): never {
  throw new AppError(503, "File storage isn't set up yet.", 'FILES_NOT_SET_UP');
}

export function createCloudinaryStore(config: CloudinaryConfig | null): FileStore {
  if (config === null) {
    return { ready: false, signUpload: notSetUp, findUpload: notSetUp, downloadLink: notSetUp };
  }
  const { cloudName, apiKey, apiSecret, timeoutMs = 10_000 } = config;
  const account = `${config.baseUrl ?? 'https://api.cloudinary.com/v1_1'}/${cloudName}`;
  // Making a signature or a link asks nobody, so only findUpload goes through it (piece 81).
  const breaker = createCircuitBreaker({ service: 'Cloudinary', failures: 5, openMs: 30_000 });
  const nowInSeconds = () => String(Math.floor(Date.now() / 1000));
  // The key says whose signature it is; it isn't secret, and isn't part of what's signed.
  const signed = (params: Record<string, string>) => ({
    ...params,
    signature: signParams(params, apiSecret),
    api_key: apiKey,
  });

  return {
    ready: true,

    signUpload({ publicId, formats }) {
      return {
        url: `${account}/${RESOURCE_TYPE}/upload`,
        fields: signed({
          public_id: publicId,
          allowed_formats: formats.join(','),
          type: DELIVERY_TYPE,
          overwrite: 'false', // the same signature sent again can't swap the file
          timestamp: nowInSeconds(), // valid for one hour after it
        }),
      };
    },

    async findUpload(publicId) {
      const what = `look up an upload`;
      let status: number;
      let text: string;
      let resetAt: string | null;
      try {
        const path = `resources/${RESOURCE_TYPE}/${DELIVERY_TYPE}/${encodeURI(publicId)}`;
        ({ status, resetAt, text } = await breaker.run(async () => {
          const res = await fetch(`${account}/${path}`, {
            headers: {
              Authorization: `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`,
            },
            signal: AbortSignal.timeout(timeoutMs),
          });
          return {
            status: res.status,
            resetAt: res.headers.get('x-featureratelimit-reset'),
            text: await res.text(),
          };
        }));
      } catch (err) {
        if (err instanceof BreakerOpenError) {
          throw new GatewayPausedError(
            err.retryAfterSeconds,
            "The file storage isn't answering right now. Nothing was saved. Try again in a minute.",
          );
        }
        // Logged here, because errorHandler doesn't log an AppError.
        console.error(`Cloudinary couldn't ${what}: ${err instanceof Error ? err.message : err}`);
        throw new GatewayError("The file storage didn't answer. Try again in a minute.");
      }
      if (status === 404) {
        return null;
      }
      const json = parseJson(text);
      if (status < 200 || status > 299) {
        const said = errorSchema.safeParse(json).data?.error.message ?? 'no reason given';
        const message = `Cloudinary couldn't ${what}: HTTP ${status}: ${said}`;
        // 420 is Cloudinary's own number for "too many requests this hour".
        if (status === 420 || status === 429) {
          console.warn(message);
          throw new GatewayBusyError(
            retryAfterOf(resetAt),
            'The file storage is getting too many requests from us right now. Try again later.',
          );
        }
        if (status >= 500) {
          console.error(message);
          throw new GatewayError("The file storage didn't answer. Try again in a minute.");
        }
        throw new Error(message); // wrong keys, or our mistake: a 500, which errorHandler logs
      }
      const result = resourceSchema.safeParse(json);
      if (!result.success) {
        throw new Error(
          `Cloudinary's answer to "${what}" isn't what we expect:\n${z.prettifyError(result.error)}`,
        );
      }
      return result.data;
    },

    downloadLink({ publicId, format }, expiresAt) {
      const query = new URLSearchParams(
        signed({
          public_id: publicId,
          format,
          type: DELIVERY_TYPE,
          expires_at: String(Math.floor(expiresAt.getTime() / 1000)),
          timestamp: nowInSeconds(),
        }),
      );
      return `${account}/${RESOURCE_TYPE}/download?${query}`;
    },
  };
}

export const fileStore: FileStore = createCloudinaryStore(cloudinaryEnv);
