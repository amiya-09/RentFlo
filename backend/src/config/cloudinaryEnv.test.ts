import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cloudinaryEnvSchema } from './cloudinaryEnv.js';

const ALL = {
  CLOUDINARY_CLOUD_NAME: 'my-cloud',
  CLOUDINARY_API_KEY: '123',
  CLOUDINARY_API_SECRET: 'top-secret',
};

describe('cloudinaryEnvSchema', () => {
  it('accepts all three, and keeps nothing else', () => {
    expect(cloudinaryEnvSchema.parse({ ...ALL, JWT_ACCESS_SECRET: 'x' })).toEqual({
      cloudName: 'my-cloud',
      apiKey: '123',
      apiSecret: 'top-secret',
    });
  });

  it('none of them, or all empty, means files are switched off', () => {
    expect(cloudinaryEnvSchema.parse({})).toBeNull();
    const empty = Object.fromEntries(Object.keys(ALL).map((name) => [name, ' ']));
    expect(cloudinaryEnvSchema.parse(empty)).toBeNull();
  });

  it.each(Object.keys(ALL))('refuses a set without %s, without printing the others', (name) => {
    const result = cloudinaryEnvSchema.safeParse({ ...ALL, [name]: '' });
    expect(result.success).toBe(false);
    const message = z.prettifyError(result.error!);
    expect(message).toContain('CLOUDINARY_API_SECRET');
    expect(message).not.toContain('top-secret');
  });
});
