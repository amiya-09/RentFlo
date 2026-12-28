import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LoadError } from '@/components/LoadError';
import { PageHeading } from '@/components/PageHeading';
import { ApiError } from '@/lib/api';

// The part of a TanStack Query result this needs.
interface Reading<T> {
  data: T | undefined;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  refetch: () => unknown;
}

// A portal page about one record: its heading (there from the start, PageHeading), the way back,
// and the record once it's read. Generic: `T` is the record, so `title` and `children` get it
// with its own type.
export function PortalRecord<T>({
  reading,
  what,
  title,
  back,
  children,
}: {
  reading: Reading<T>;
  what: string; // "invoice"
  title: (record: T) => string;
  back: { to: string; label: string };
  children: (record: T) => ReactNode;
}) {
  const { data, error } = reading;
  const Name = what.charAt(0).toUpperCase() + what.slice(1);
  const missing = data === undefined && error instanceof ApiError && error.status === 404;
  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <p className="text-sm">
          <Link to={back.to} className="underline">
            {back.label}
          </Link>
        </p>
        <PageHeading>
          {data !== undefined ? title(data) : missing ? `${Name} not found` : Name}
        </PageHeading>
      </div>
      {data !== undefined ? (
        children(data)
      ) : missing ? (
        // Somebody else's looks the same as one that doesn't exist: the API doesn't tell.
        <p>There's no {what} of yours at this address.</p>
      ) : reading.isError ? (
        <LoadError
          what={`this ${what}`}
          error={error}
          onRetry={() => void reading.refetch()}
          retrying={reading.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading…</p>
      )}
    </section>
  );
}
