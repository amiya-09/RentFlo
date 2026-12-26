import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRequestId } from './useRequestId';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const open = (key: string) => renderHook(() => useRequestId(key));

describe('useRequestId', () => {
  it('is a uuid, made once: the same on every render of the form', () => {
    const { result, rerender } = open('payment:1');
    const [first] = result.current;
    rerender();
    rerender();
    expect(result.current[0]).toBe(first);
    expect(first).toMatch(UUID);
  });

  it('the same again when the form is opened again, until the write is recorded', () => {
    const first = open('payment:1');
    const [id, release] = first.result.current;
    first.unmount();
    const second = open('payment:1');
    expect(second.result.current[0]).toBe(id);

    act(() => release());
    second.rerender();
    expect(second.result.current[0]).toBe(id); // this form can't start a second payment
    expect(open('payment:1').result.current[0]).not.toBe(id);
  });

  it('each thing being recorded has its own', () => {
    const a = open('payment:1').result.current;
    const b = open('payment:2').result.current;
    expect(a[0]).not.toBe(b[0]);
    act(() => a[1]());
    expect(open('payment:2').result.current[0]).toBe(b[0]);
  });
});
