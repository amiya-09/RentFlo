import { QueryClient } from '@tanstack/react-query';
import { ApiError, NetworkError } from './api';

// How many more times a failed read is sent, after the first try.
export const QUERY_RETRIES = 2;

// Reads (queries) only. No answer, or a 5xx, may be passing, so it's asked again, up to
// QUERY_RETRIES more times; TanStack Query waits 1 s, then 2 s, between tries. A refusal
// (4xx) won't change if asked again, so it's shown at once. Anything else is a bug in the
// app (a TypeError, a bad body), and asking again would only hide it for a few seconds.
// `failureCount` is how many tries have failed before this one: 0 on the first failure.
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= QUERY_RETRIES) {
    return false;
  }
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
}

// The app's one QueryClient (main.tsx). A function, so tests get the same settings fresh.
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetryQuery },
      // Writes are never sent again by the library. A write that got no answer, or a 5xx,
      // may have been saved; sending it again could record a payment twice. The screen says
      // so and the Owner decides (writes with a requestId can be retried safely by hand).
      // 0 is already TanStack Query's default; it's written here so nobody has to know that,
      // and so a change of default in a later version can't turn retries on.
      mutations: { retry: 0 },
    },
  });
}
