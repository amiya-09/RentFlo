import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBreather } from './breather.js';

let now = 0;
beforeEach(() => {
  now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

it('goes straight on until the time is up', () => {
  const breathe = createBreather(15);
  now = 14;
  expect(breathe()).toBeUndefined();
  now = 15;
  expect(breathe()).toBeInstanceOf(Promise);
});

it('lets what was waiting go first', async () => {
  const breathe = createBreather(0);
  const order: string[] = [];
  setImmediate(() => order.push('another request'));
  await breathe();
  order.push('the long work goes on');
  expect(order).toEqual(['another request', 'the long work goes on']);
});

it('counts from when it got the thread back, not from when it gave it away', async () => {
  const breathe = createBreather(15);
  now = 20;
  const pause = breathe();
  now = 500; // the others took a while
  await pause;
  now = 510;
  expect(breathe()).toBeUndefined();
});
