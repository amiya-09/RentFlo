import { expect, it } from 'vitest';
import { rateLimitKeyForIp } from './clientIp.js';

it.each([
  ['203.0.113.7', '203.0.113.7'],
  ['unknown', 'unknown'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
  ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
  ['2001:0db8:0001:0002::9', '2001:db8:1:2::/64'], // the same network, written differently
  ['2001:db8:1:3::9', '2001:db8:1:3::/64'], // the neighbour
  ['2001:db8::1', '2001:db8:0:0::/64'],
  ['::1', '0:0:0:0::/64'],
  ['1::2:3:4:5:6:7', '1:0:2:3::/64'], // "::" standing for a single group
  ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
  ['fe80::1%en0', 'fe80:0:0:0::/64'],
])('%s counts as %s', (ip, key) => {
  expect(rateLimitKeyForIp(ip)).toBe(key);
});
