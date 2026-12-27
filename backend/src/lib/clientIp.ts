import { isIPv4, isIPv6 } from 'node:net';
import type { Request } from 'express';

// Node reports an IPv4 client on a dual-stack socket as "::ffff:1.2.3.4". Strip that so
// one client always has one form in audit rows, however it connected.
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : undefined;
  return mapped && isIPv4(mapped) ? mapped : ip;
}

// The caller's IP as the app sees it. req.ip honours the app's 'trust proxy' setting
// (TRUST_PROXY), so behind a proxy it is the client's address, not the proxy's.
export function clientIp(req: Request): string {
  return normalizeIp(req.ip);
}

// What a rate limit counts a caller under. An IPv4 address stands for itself. An IPv6 one is cut
// to its first 64 bits (four groups), because a home or a phone gets that whole network and could
// otherwise use a new address for every request. Audit rows keep the full address.
export function rateLimitKeyForIp(ip: string): string {
  if (!isIPv6(ip)) {
    return ip;
  }
  // '::' stands for as many zero groups as are missing, so only what's before it counts here:
  // groups after it are among the last ones, unless '::' stands for very few.
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const before = head === '' ? [] : head.split(':');
  const after = tail === undefined || tail === '' ? [] : tail.split(':');
  // An IPv4 address at the end ("64:ff9b::1.2.3.4") takes two groups' place.
  const afterLength = after.length + (after.at(-1)?.includes('.') ? 1 : 0);
  const zeros = tail === undefined ? 0 : 8 - before.length - afterLength;
  const groups = [...before, ...Array<string>(zeros).fill('0'), ...after].slice(0, 4);
  // "0db8" and "db8" are the same group.
  return `${groups.map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

export function rateLimitIp(req: Request): string {
  return rateLimitKeyForIp(clientIp(req));
}
