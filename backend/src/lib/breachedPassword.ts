import { createHash } from 'node:crypto';
import { validationFailed } from './AppError.js';
import { createCircuitBreaker, type CircuitBreaker } from './circuitBreaker.js';

// Refuses a password that is in a known data breach, the first ones an attacker tries (NIST
// SP 800-63B). Asked of Have I Been Pwned, which never learns the password: we send the first 5
// characters of its SHA-1, get back the endings of every breached password that starts the same
// way (hundreds), and look for ours in that list here. Free, and it needs no key.

export interface BreachCheckConfig {
  baseUrl?: string; // the tests point these two at a local server
  timeoutMs?: number;
  breaker?: CircuitBreaker;
}

// Fewer failures than the others: here somebody waits 3 seconds each time, for a check that is
// then skipped anyway (piece 81).
const theirBreaker = createCircuitBreaker({
  service: 'Have I Been Pwned',
  failures: 3,
  openMs: 60_000,
});

// If the service doesn't answer, the password is accepted: somebody mustn't be locked out of
// their own account because another company's server is down. The length rule still applies.
export async function isBreachedPassword(
  password: string,
  {
    baseUrl = 'https://api.pwnedpasswords.com',
    timeoutMs = 3_000,
    breaker = theirBreaker,
  }: BreachCheckConfig = {},
): Promise<boolean> {
  // SHA-1 is broken for signatures, but this is only their list's index.
  const hash = createHash('sha1').update(password).digest('hex').toUpperCase();
  const prefix = hash.slice(0, 5);
  const ending = hash.slice(5);
  try {
    const { status, text } = await breaker.run(async () => {
      const res = await fetch(`${baseUrl}/range/${prefix}`, {
        // Adds made-up endings, so the size of the answer doesn't hint at the prefix.
        headers: { 'Add-Padding': 'true' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, text: await res.text() };
    });
    if (status !== 200) {
      throw new Error(`HTTP ${status}`);
    }
    // One "ENDING:COUNT" per line; the made-up ones have count 0.
    const lines = text.split(/\r?\n/);
    return lines.some((line) => {
      const [found, count] = line.split(':');
      return found === ending && Number(count) > 0;
    });
  } catch (err) {
    console.warn('Breached-password check skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// For every place a password is set. `field` is the body's key, so the form shows it there.
export async function refuseBreachedPassword(password: string, field: string): Promise<void> {
  if (await isBreachedPassword(password)) {
    throw validationFailed([
      {
        path: [field],
        message:
          'This password has appeared in a data breach, so it is easy to guess. Choose another one.',
      },
    ]);
  }
}
