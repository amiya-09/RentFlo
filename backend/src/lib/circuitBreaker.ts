// A circuit breaker for one outside service (piece 81). When Razorpay is down, every request to it
// waits 10 seconds for nothing. After a few of those in a row the breaker "opens": further calls
// are refused at once, without asking. A little later it lets ONE call through to see whether the
// service is back, and closes again if it is.
//
//   closed  ── some failures in a row ──▶  open  ── after a pause, one call ──▶  closed, or open again
//
// Only "didn't answer properly" is a failure: nothing arrived, or a 5xx. A refusal is an answer
// (wrong amount, unknown id, too many requests), and says the service works.
//
// The state is in memory, one per client, so the API and the worker each find out for themselves.
// Shared in Redis it would save a handful of calls per outage, and cost a Redis call on every
// payment and one more thing that can fail. A restart forgets it and simply asks.

export interface BreakerConfig {
  service: string; // for the log
  failures: number; // in a row, before it opens
  openMs: number;
}

// Thrown instead of asking.
export class BreakerOpenError extends Error {
  constructor(
    service: string,
    readonly retryAfterSeconds: number,
  ) {
    super(`${service} isn't answering, so it wasn't asked`);
    this.name = 'BreakerOpenError';
  }
}

export interface CircuitBreaker {
  // Runs one call, or throws BreakerOpenError. `work` throws when no answer came; an answer has a
  // status. Whatever it throws or returns is passed on as it is.
  run<T extends { status: number }>(work: () => Promise<T>): Promise<T>;
  // How long calls are still refused, or null when the next one would go through. Only looks.
  pausedForSeconds(): number | null;
}

// Failures further apart than this aren't one outage.
const SAME_OUTAGE_MS = 2 * 60_000;
// While the one call is out: its own time limit isn't known here, so this is only a hint.
const PROBE_HINT_MS = 10_000;

export function createCircuitBreaker(
  { service, failures, openMs }: BreakerConfig,
  // A clock that only ever goes forward, unlike Date. A parameter so the tests needn't wait.
  now: () => number = () => performance.now(),
): CircuitBreaker {
  let inARow = 0;
  let lastFailureAt = -Infinity;
  let openUntil: number | null = null; // null: closed
  let probing = false;
  // Goes up whenever the breaker opens or closes. A call remembers the number it started with, so
  // an answer that comes in later than that no longer counts: it's about another time.
  let round = 0;

  const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

  function pausedForSeconds(): number | null {
    if (openUntil === null) return null;
    if (now() < openUntil) return seconds(openUntil - now());
    return probing ? seconds(PROBE_HINT_MS) : null;
  }

  function open(why: string): void {
    openUntil = now() + openMs;
    round += 1;
    console.error(`${service} ${why}. Not asking it for ${openMs / 1000} s.`);
  }

  function failed(started: number): void {
    if (started !== round) return;
    if (probing) {
      probing = false;
      open("still isn't answering");
      return;
    }
    inARow = now() - lastFailureAt > SAME_OUTAGE_MS ? 1 : inARow + 1;
    lastFailureAt = now();
    if (inARow >= failures) {
      open(`didn't answer ${inARow} times in a row`);
    }
  }

  function answered(started: number): void {
    if (started !== round) return;
    inARow = 0;
    if (probing) {
      probing = false;
      openUntil = null;
      round += 1;
      console.log(`${service} is answering again.`);
    }
  }

  return {
    pausedForSeconds,

    async run(work) {
      // No `await` from here until `probing` is set, so of many calls at once only one gets past.
      const paused = pausedForSeconds();
      if (paused !== null) {
        throw new BreakerOpenError(service, paused);
      }
      if (openUntil !== null) {
        probing = true;
      }
      const started = round;
      let result;
      try {
        result = await work();
      } catch (err) {
        failed(started);
        throw err;
      }
      if (result.status >= 500) {
        failed(started);
      } else {
        answered(started);
      }
      return result;
    },
  };
}
