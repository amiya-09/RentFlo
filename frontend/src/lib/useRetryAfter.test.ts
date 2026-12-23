import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { useRetryAfter } from './useRetryAfter';

const busy = (seconds?: number) => new ApiError(503, 'Busy', 'GATEWAY_BUSY', [], seconds);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useRetryAfter', () => {
  it('counts Retry-After down once a second, and stops at 0', () => {
    // One error object for every render: a new one each time would start a new countdown.
    const error = busy(3);
    const { result } = renderHook(() => useRetryAfter(error));
    expect(result.current).toBe(3);

    act(() => vi.advanceTimersByTime(999));
    expect(result.current).toBe(3);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(2);
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current).toBe(0);
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current).toBe(0);
  });

  it('a new error starts a new countdown at once', () => {
    const first = busy(10);
    const { result, rerender } = renderHook(({ error }) => useRetryAfter(error), {
      initialProps: { error: first as unknown },
    });
    act(() => vi.advanceTimersByTime(4000));
    expect(result.current).toBe(6);

    rerender({ error: busy(45) });
    expect(result.current).toBe(45);

    rerender({ error: null });
    expect(result.current).toBe(0);
  });

  it('counts by the clock: a late timer (a background tab) still shows the real time left', () => {
    const error = busy(30);
    const { result } = renderHook(() => useRetryAfter(error));

    // The clock moves 20 s while no timer fires, as when a browser pauses a hidden tab.
    vi.setSystemTime(Date.now() + 20_000);
    act(() => vi.advanceTimersByTime(250));
    expect(result.current).toBe(10);
  });

  it.each([
    ['no error', null],
    ['an ApiError without Retry-After', busy(undefined)],
    ['another error', new Error('x')],
  ])('%s → 0', (_name, error) => {
    const { result } = renderHook(() => useRetryAfter(error));
    expect(result.current).toBe(0);
  });
});
