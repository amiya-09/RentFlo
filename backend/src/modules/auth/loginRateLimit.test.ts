import { describe, expect, it } from 'vitest';
import { normalizeIp } from './loginRateLimit.js';

describe('normalizeIp', () => {
  it('gives an IPv4 client one key however it connected', () => {
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
    // Not an IPv4-mapped address, so left alone.
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normalizeIp('::ffff:abcd')).toBe('::ffff:abcd');
    // req.ip can be undefined if the socket is already gone.
    expect(normalizeIp(undefined)).toBe('unknown');
  });
});
