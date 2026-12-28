import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTENT_SECURITY_POLICY } from './csp.ts';

const caddyfile = readFileSync(resolve(import.meta.dirname, '../deploy/Caddyfile'), 'utf8');
const rules = CONTENT_SECURITY_POLICY.split('; ');
const rule = (name: string) => rules.find((one) => one.startsWith(`${name} `));

describe('the Content-Security-Policy', () => {
  it('is the same behind Caddy as in the preview', () => {
    const sent = /^\s*header Content-Security-Policy "(.*)"$/m.exec(caddyfile)?.[1];
    expect(sent).toBe(CONTENT_SECURITY_POLICY);
  });

  it('runs scripts from us and the one address Razorpay documents, and no inline ones', () => {
    expect(rule('script-src')).toBe("script-src 'self' https://checkout.razorpay.com");
  });

  it('lets nobody frame us', () => {
    expect(rule('frame-ancestors')).toBe("frame-ancestors 'none'");
  });
});
