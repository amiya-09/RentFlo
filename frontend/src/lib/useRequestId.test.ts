import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRequestId } from './useRequestId';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('useRequestId', () => {
  it('is a uuid, made once: the same on every render of the form', () => {
    const { result, rerender } = renderHook(() => useRequestId());
    const [first] = result.current;

    rerender();
    rerender();
    expect(result.current[0]).toBe(first);
    expect(first).toMatch(UUID);
  });

  it('renew() gives the next entry a new one', () => {
    const { result } = renderHook(() => useRequestId());
    const [first, renew] = result.current;

    act(() => renew());
    expect(result.current[0]).not.toBe(first);
    expect(result.current[0]).toMatch(UUID);
  });

  it('two forms have two ids', () => {
    const a = renderHook(() => useRequestId());
    const b = renderHook(() => useRequestId());
    expect(a.result.current[0]).not.toBe(b.result.current[0]);
  });
});
