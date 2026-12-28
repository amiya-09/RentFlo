import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLine, LineError, type Line } from './oneAtATime.js';

// The line that reports stand in (piece 84), with a clock that the tests move.

const LIMITS = { waiting: 2, waitMs: 1_000, workMs: 600 };
const here = () => new AbortController().signal; // somebody who doesn't hang up
const refused = (reason: string) => expect.objectContaining({ name: 'LineError', reason }) as Error;

let line: Line;
let order: string[];

beforeEach(() => {
  vi.useFakeTimers();
  line = createLine(LIMITS);
  order = [];
});

afterEach(() => {
  // Nobody left a timer behind.
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

// Work that takes `ms`, and writes down when it started and ended.
const work = (name: string, ms: number) => async () => {
  order.push(`${name} starts`);
  await new Promise((resolve) => setTimeout(resolve, ms));
  order.push(`${name} ends`);
  return name;
};

describe('one at a time', () => {
  it('in the order they came', async () => {
    const all = ['a', 'b', 'c'].map((name) => line.run(work(name, 100), here()));
    await vi.advanceTimersByTimeAsync(300);
    expect(await Promise.all(all)).toEqual(['a', 'b', 'c']);
    expect(order).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
  });

  it('is free again after the last one', async () => {
    for (const name of ['a', 'b']) {
      const one = line.run(work(name, 100), here());
      await vi.advanceTimersByTimeAsync(0);
      expect(order.at(-1)).toBe(`${name} starts`);
      await vi.advanceTimersByTimeAsync(100);
      expect(await one).toBe(name);
    }
  });

  it('somebody new never gets in front of those who wait', async () => {
    const a = line.run(work('a', 100), here());
    const b = line.run(work('b', 100), here());
    // Asks at the very moment that a is done.
    const c = a.then(() => line.run(work('c', 100), here()));
    await vi.advanceTimersByTimeAsync(300);
    await Promise.all([a, b, c]);
    expect(order.filter((what) => what.endsWith('starts'))).toEqual([
      'a starts',
      'b starts',
      'c starts',
    ]);
  });
});

describe('who gets no turn', () => {
  it('one too many: refused at once, and the others keep their places', async () => {
    const all = ['a', 'b', 'c'].map((name) => line.run(work(name, 100), here()));
    await expect(line.run(work('d', 100), here())).rejects.toEqual(refused('FULL'));
    await vi.advanceTimersByTimeAsync(300);
    expect(await Promise.all(all)).toEqual(['a', 'b', 'c']);
    expect(order).not.toContain('d starts');
  });

  it('waited too long: goes, and is never started', async () => {
    // Each work is allowed 600 ms, so the third is still waiting after 1,000.
    const all = Promise.allSettled(['a', 'b', 'c'].map((n) => line.run(work(n, 550), here())));
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await all)[2]).toEqual({ status: 'rejected', reason: refused('WAITED') });
    expect(order).not.toContain('c starts');
  });

  it('hung up while waiting: the place is free for somebody else at once', async () => {
    const left = new AbortController();
    const a = line.run(work('a', 100), here());
    const b = line.run(work('b', 100), left.signal);
    const c = line.run(work('c', 100), here());
    left.abort();
    await expect(b).rejects.toEqual(refused('LEFT'));
    const d = line.run(work('d', 100), here()); // would have been one too many
    await vi.advanceTimersByTimeAsync(300);
    expect(await Promise.all([a, c, d])).toEqual(['a', 'c', 'd']);
    expect(order).not.toContain('b starts');
  });

  it('hung up before asking: not even started', async () => {
    await expect(line.run(work('a', 100), AbortSignal.abort())).rejects.toEqual(refused('LEFT'));
    expect(order).toEqual([]);
  });
});

describe('whatever happens to one, the next gets its turn', () => {
  it.each([
    ['fails', () => Promise.reject(new Error('no'))],
    [
      'throws at once',
      () => {
        throw new Error('no');
      },
    ],
  ])('it %s', async (_what, broken) => {
    const a = expect(line.run(broken, here())).rejects.toThrow('no');
    const b = line.run(work('b', 100), here());
    await vi.advanceTimersByTimeAsync(100);
    await a;
    expect(await b).toBe('b');
  });

  it('it never ends: left behind after its time', async () => {
    const a = expect(line.run(() => new Promise(() => {}), here())).rejects.toEqual(
      refused('TOO_LONG'),
    );
    const b = line.run(work('b', 100), here());
    await vi.advanceTimersByTimeAsync(599);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(101);
    await a;
    expect(await b).toBe('b');
  });

  it('it ends or fails much later: nothing happens twice', async () => {
    let fail = (_err: Error) => {};
    const a = expect(
      line.run(() => new Promise((_resolve, reject) => (fail = reject)), here()),
    ).rejects.toBeInstanceOf(LineError);
    await vi.advanceTimersByTimeAsync(600);
    await a;
    const b = line.run(work('b', 100), here());
    const c = line.run(work('c', 100), here());
    fail(new Error('too late')); // must neither crash the process nor end b's turn
    await vi.advanceTimersByTimeAsync(50);
    expect(order).toEqual(['b starts']);
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([b, c]);
    expect(order).toEqual(['b starts', 'b ends', 'c starts', 'c ends']);
  });
});
