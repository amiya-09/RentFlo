import { createHash, randomBytes } from 'node:crypto';

// Random secrets we hand out (refresh tokens, invite and reset links) and the hash we
// store instead of them. The tokens are 256 random bits, so a fast hash is safe: nobody
// can brute-force an input that big. Passwords are different (lib/password.ts, scrypt).

// 32 random bytes as base64url: 43 URL-safe characters, no padding.
export function newRandomToken(): string {
  return randomBytes(32).toString('base64url');
}

// SHA-256 as lowercase hex. Also used to key Redis counters by email without storing it.
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
