import { MutationObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi, type Reply } from '@/test/mockApi';
import { refusal } from '@/test/replies';
import { ApiError, NetworkError, apiFetch } from './api';
import { createQueryClient } from './queryClient';

// The app's own QueryClient settings, through apiFetch and the fake API. Fake timers skip
// TanStack Query's waits between tries (1 s, then 2 s) instead of sleeping through them.
// renderWithApp turns retries off for screen tests; this file is where they're checked.

const PAGE = { items: [], nextCursor: null };
const NO_ANSWER: Reply = { networkError: true };
const LONG_ENOUGH_MS = 60_000; // far past any retry delay

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function readBuildings() {
  return createQueryClient().fetchQuery({
    queryKey: ['buildings'],
    queryFn: ({ signal }) => apiFetch('/buildings', { signal }),
  });
}

function createBuilding() {
  const observer = new MutationObserver(createQueryClient(), {
    mutationFn: (body: { name: string }) => apiFetch('/buildings', { method: 'POST', body: body }),
  });
  return observer.mutate({ name: 'Sunrise' });
}

describe('writes (mutations) are never sent again by the library', () => {
  it.each([
    ['no answer', NO_ANSWER, NetworkError],
    ['500', refusal(500, 'INTERNAL'), ApiError],
    ['502', refusal(502, 'GATEWAY_ERROR'), ApiError],
    ['503', refusal(503, 'GATEWAY_BUSY'), ApiError],
  ])('%s: the POST is sent once and the error is shown', async (_, reply, errorClass) => {
    // A list of one reply: a second POST would fail the test with "no reply".
    const api = mockApi({ 'POST /api/v1/buildings': [reply] });

    const settled = expect(createBuilding()).rejects.toBeInstanceOf(errorClass);
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    await settled;
    expect(api.requests).toHaveLength(1);
  });
});

describe('reads (queries): two more tries on no answer or a 5xx, none otherwise', () => {
  it('a 503 then a 200: tried again after 1 s and shows the answer', async () => {
    const api = mockApi({
      'GET /api/v1/buildings': [refusal(503, 'SERVICE_UNAVAILABLE'), { body: PAGE }],
    });

    const result = readBuildings();
    await vi.advanceTimersByTimeAsync(999);
    expect(api.requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(PAGE);
    expect(api.requests).toHaveLength(2);
  });

  it.each([
    ['no answer', NO_ANSWER, NetworkError],
    ['500', refusal(500, 'INTERNAL'), ApiError],
    ['503', refusal(503, 'SERVICE_UNAVAILABLE'), ApiError],
  ])('%s every time: 3 tries in all, then the error', async (_, reply, errorClass) => {
    const api = mockApi({ 'GET /api/v1/buildings': [reply, reply, reply] });

    const settled = expect(readBuildings()).rejects.toBeInstanceOf(errorClass);
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    await settled;
    expect(api.requests).toHaveLength(3);
  });

  it.each([
    ['400', refusal(400, 'VALIDATION_ERROR')],
    ['401', refusal(401, 'UNAUTHENTICATED')],
    ['403', refusal(403, 'FORBIDDEN')],
    ['404', refusal(404, 'NOT_FOUND')],
    ['409', refusal(409, 'INVALID_STATUS')],
    ['429', { ...refusal(429, 'RATE_LIMITED'), headers: { 'Retry-After': '30' } }],
  ])('a %s refusal: asked once, shown at once', async (status, reply) => {
    const api = mockApi({ 'GET /api/v1/buildings': [reply] });

    const settled = expect(readBuildings()).rejects.toMatchObject({ status: Number(status) });
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    await settled;
    expect(api.requests).toHaveLength(1);
  });

  it('a bug in the app (not an API error): not tried again, so it shows', async () => {
    const queryFn = vi.fn(() => Promise.reject(new TypeError('items is undefined')));

    const settled = expect(
      createQueryClient().fetchQuery({ queryKey: ['broken'], queryFn }),
    ).rejects.toThrow('items is undefined');
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    await settled;
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});
