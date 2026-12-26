import type { UseQueryResult } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';

// The pages that show what a write will do before doing it: activate, end, back out.

// May the Owner confirm? Only what's on screen now: a preview still being read, or read again,
// or refused, isn't something to agree to.
export function isReady(preview: UseQueryResult): boolean {
  return preview.isSuccess && !preview.isFetching;
}

// The server said no (a 4xx), as opposed to "couldn't be read". LeaseRefusal shows these.
export function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.status < 500;
}

// The server's message about one field, if the refusal is about it.
export function messageFor(field: string, error: unknown): string | null {
  return error instanceof ApiError
    ? (error.details.find(({ path }) => path[0] === field)?.message ?? null)
    : null;
}
