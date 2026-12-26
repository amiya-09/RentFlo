import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { LoadError } from '@/components/LoadError';
import { isRefusal } from './previews';

// A preview once it's known. Nothing when it was refused: LeaseRefusal says why, and what
// would have happened no longer matters. isError is asked first, because a refetch that was
// refused leaves the earlier preview in `data`.
export function PreviewGate<T>({
  preview,
  what,
  children,
}: {
  preview: UseQueryResult<T>;
  what: string; // "what activating will bill"
  children: (data: T) => ReactNode;
}) {
  if (preview.isError) {
    return isRefusal(preview.error) ? null : (
      <LoadError
        what={what}
        error={preview.error}
        onRetry={() => void preview.refetch()}
        retrying={preview.isFetching}
      />
    );
  }
  return preview.data === undefined ? (
    <p className="text-muted-foreground">Working out {what}…</p>
  ) : (
    children(preview.data)
  );
}
