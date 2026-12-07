import { isIPv4 } from 'node:net';
import type { Request } from 'express';

// Node reports an IPv4 client on a dual-stack socket as "::ffff:1.2.3.4". Strip that so
// one client always has one rate-limit key and one form in audit rows, however it connected.
// Known gap: IPv6 addresses are counted one by one, not per /64 network (ARCHITECTURE §6).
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
