import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useLease, type LeaseAction, type LeaseDetail } from '@/api/leases';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatusBadge } from '@/components/StatusBadge';
import { ApiError } from '@/lib/api';

// The frame of every page that does one thing to a lease: edit it, end it, activate it. Reads
// the lease, and shows the form only if the server lists the action for it.
//
// `children` is a function: it's called with the lease once there is one, so a form never has
// to handle "not loaded yet".
export function LeaseActionPage({
  title,
  action,
  children,
}: {
  title: string;
  action: LeaseAction;
  children: (lease: LeaseDetail) => ReactNode;
}) {
  const { id = '' } = useParams();
  const lease = useLease(id);

  if (lease.error instanceof ApiError && lease.error.status === 404) {
    return <RecordNotFound what="lease" listPath="/leases" listName="Leases" />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">{title}</h1>
      {lease.data !== undefined ? (
        <Gate key={id} lease={lease.data} action={action}>
          {children}
        </Gate>
      ) : lease.isError ? (
        <LoadError
          what="this lease"
          error={lease.error}
          onRetry={() => void lease.refetch()}
          retrying={lease.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the lease…</p>
      )}
    </section>
  );
}

function Gate({
  lease,
  action,
  children,
}: {
  lease: LeaseDetail;
  action: LeaseAction;
  children: (lease: LeaseDetail) => ReactNode;
}) {
  // Decided once, when the page opens. Asking on every render would replace the form with
  // "not possible" the moment it succeeds (an ended lease can't be ended), just before the
  // page leaves; and would hide the server's reason when it's refused.
  const [allowed] = useState(() => lease.allowedActions.includes(action));
  return (
    <>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <Link to={`/leases/${lease.id}`} className="underline">
          Flat {lease.flat.number}, {lease.building.name}
        </Link>
        <span>{lease.tenants.map((tenant) => tenant.name).join(', ')}</span>
        {!allowed && <StatusBadge kind="lease" status={lease.status} />}
      </p>
      {allowed ? (
        children(lease)
      ) : (
        <p>
          That isn't possible for this lease as it is now.{' '}
          <Link to={`/leases/${lease.id}`} className="underline">
            Back to the lease
          </Link>
        </p>
      )}
    </>
  );
}
