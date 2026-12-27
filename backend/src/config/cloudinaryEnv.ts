import { z } from 'zod';
import { loadEnv } from './coreEnv.js';

// Where uploaded files live (group G). The API only: the worker never touches a file.
//
// All three or none. Without them the API still starts, and only the file endpoints answer
// "not set up yet" (503), so nobody needs a Cloudinary account to work on the rest. A half-filled
// set is a mistake, and stops the start.

// `CLOUDINARY_API_KEY=` in a .env file is an empty string, which means "not set".
const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

export const cloudinaryEnvSchema = z
  .object({
    CLOUDINARY_CLOUD_NAME: optional,
    CLOUDINARY_API_KEY: optional,
    CLOUDINARY_API_SECRET: optional,
  })
  .transform((vars, ctx) => {
    const {
      CLOUDINARY_CLOUD_NAME: cloudName,
      CLOUDINARY_API_KEY: apiKey,
      CLOUDINARY_API_SECRET: apiSecret,
    } = vars;
    if (cloudName !== undefined && apiKey !== undefined && apiSecret !== undefined) {
      return { cloudName, apiKey, apiSecret };
    }
    if (cloudName === undefined && apiKey === undefined && apiSecret === undefined) {
      return null;
    }
    ctx.addIssue({
      code: 'custom',
      message: 'Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET, or none',
    });
    return z.NEVER; // "this value is never used": the issue above fails the whole parse
  });

export const cloudinaryEnv = loadEnv(cloudinaryEnvSchema);
