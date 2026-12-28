import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BreakerOpenError, createCircuitBreaker, type CircuitBreaker } from './circuitBreaker.js';

let clock: number;
let breaker: CircuitBreaker;
let asked: number;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  clock = 1_000_000;
  asked = 0;
  breaker = createCircuitBreaker({ service: 'Test', failures: 5, openMs: 30_000 }, () => clock);
});

const answer = (status = 200) =>
  breaker.run(async () => {
    asked += 1;
    return { status };
  });
const noAnswer = () =>
  breaker
    .run(async () => {
      asked += 1;
      throw new Error('silence');
    })
    .catch((err: unknown) => err);

async function openIt(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await noAnswer();
  asked = 0;
}

// A call that is on its way until the test ends it.
function pending() {
  let finish!: (result: { status: number }) => void;
  let fail!: (err: Error) => void;
  const call = breaker
    .run(() => {
      asked += 1;
      return new Promise<{ status: number }>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    })
    .catch((err: unknown) => err);
  return { call, finish, fail };
}

describe('opening', () => {
  it('passes the answer or the error on as it is', async () => {
    expect(await answer(404)).toEqual({ status: 404 });
    expect(await noAnswer()).toEqual(new Error('silence'));
  });

  it('opens at the fifth failure in a row, and then refuses without asking', async () => {
    for (let i = 0; i < 4; i += 1) await noAnswer();
    expect(breaker.pausedForSeconds()).toBeNull();
    await answer(500); // a 5xx counts too, and is still handed over
    expect(asked).toBe(5);

    const err = await noAnswer();
    expect(err).toBeInstanceOf(BreakerOpenError);
    expect(err).toMatchObject({ retryAfterSeconds: 30 });
    expect(asked).toBe(5);
    clock += 12_500;
    expect(breaker.pausedForSeconds()).toBe(18);
  });

  it.each([200, 400, 401, 404, 409, 429])(
    'HTTP %i is an answer: it starts over',
    async (status) => {
      for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 4; i += 1) await noAnswer();
        await answer(status);
      }
      expect(breaker.pausedForSeconds()).toBeNull();
    },
  );

  it('failures more than two minutes apart are not one outage', async () => {
    for (let i = 0; i < 12; i += 1) {
      await noAnswer();
      clock += 120_001;
    }
    expect(breaker.pausedForSeconds()).toBeNull();
  });
});

describe('closing again', () => {
  beforeEach(openIt);

  it('lets one call through after the pause, and an answer closes it', async () => {
    clock += 30_000;
    expect(breaker.pausedForSeconds()).toBeNull();
    await answer();
    await answer();
    expect(asked).toBe(2);
    for (let i = 0; i < 4; i += 1) await noAnswer();
    expect(breaker.pausedForSeconds()).toBeNull(); // it counts from zero again
  });

  it('a refusal closes it as well', async () => {
    clock += 30_000;
    await answer(429);
    await answer();
    expect(asked).toBe(2);
  });

  it('one more failure opens it for another pause', async () => {
    clock += 30_000;
    await noAnswer();
    expect(asked).toBe(1);
    expect(breaker.pausedForSeconds()).toBe(30);
    clock += 29_999;
    expect(await noAnswer()).toBeInstanceOf(BreakerOpenError);
    clock += 1;
    await answer();
    expect(breaker.pausedForSeconds()).toBeNull();
  });

  it('of many calls at once, exactly one asks', async () => {
    clock += 30_000;
    const calls = Array.from({ length: 50 }, () => pending());
    const refused = await Promise.all(calls.slice(1).map(({ call }) => call));
    expect(refused.every((err) => err instanceof BreakerOpenError)).toBe(true);
    expect(asked).toBe(1);
    calls[0]!.finish({ status: 200 });
    await calls[0]!.call;
    expect(breaker.pausedForSeconds()).toBeNull();
  });
});

describe('answers that come in late', () => {
  it('a success from before it opened does not close it', async () => {
    const slow = pending();
    await openIt();
    slow.finish({ status: 200 });
    await slow.call;
    expect(breaker.pausedForSeconds()).toBe(30);
  });

  it('a success from before it opened does not count as the one call either', async () => {
    const slow = pending();
    await openIt();
    clock += 30_000;
    const probe = pending();
    slow.finish({ status: 200 });
    await slow.call;
    expect(await noAnswer()).toBeInstanceOf(BreakerOpenError); // still waiting for the probe
    probe.fail(new Error('silence'));
    await probe.call;
    expect(breaker.pausedForSeconds()).toBe(30);
  });

  it('a failure from before it closed does not open it, nor lengthen the pause', async () => {
    const slow = Array.from({ length: 6 }, () => pending());
    await openIt();
    clock += 10_000;
    slow[0]!.fail(new Error('silence'));
    await slow[0]!.call;
    expect(breaker.pausedForSeconds()).toBe(20);
    clock += 20_000;
    await answer();
    for (const { call, fail } of slow.slice(1)) {
      fail(new Error('silence'));
      await call;
    }
    expect(breaker.pausedForSeconds()).toBeNull();
  });
});
