import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// scrypt is a deliberately slow, memory-hard hash built into Node, so no extra library.
// Cost follows OWASP's scrypt guidance (N=2^15, r=8, p=3): ~32 MiB of memory per hash,
// which makes guessing passwords on GPUs expensive.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// Node refuses scrypt above 32 MiB by default; our cost needs exactly that, so allow headroom.
const MAX_MEMORY = 64 * 1024 * 1024;

function deriveKey(
  password: string,
  salt: Buffer,
  keyBytes: number,
  cost: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyBytes, { ...cost, maxmem: MAX_MEMORY }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

// Stored format: "scrypt$N$r$p$salt$hash". Keeping the cost in the string means we can
// raise it later and old hashes still verify with the cost they were created with.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt, KEY_BYTES, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join(
    '$',
  );
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, n, r, p, salt, hash] = stored.split('$');
  // With noUncheckedIndexedAccess each part is `string | undefined`; this check narrows them to string.
  if (algorithm !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;

  const expected = Buffer.from(hash, 'base64');
  const actual = await deriveKey(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  // Constant-time comparison: how long it takes doesn't reveal how many bytes matched.
  return timingSafeEqual(actual, expected);
}
