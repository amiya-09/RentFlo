import type { LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { ApiError, NetworkError } from '@/lib/api';
import { errorText } from '@/lib/forms';

// Why a lease can't be activated, ended or changed: the server's message, and the way out
// when its code has one. Used for a refused preview and for a refused write.
export function LeaseRefusal({
  error,
  lease,
  write = false,
}: {
  error: unknown; // null: nothing to show
  lease: LeaseDetail;
  write?: boolean; // the error is a write's, not a preview's
}) {
  if (error === null) {
    return null;
  }
  // No answer, or a 5xx, from a write: it may have happened. These writes issue numbered
  // documents and can't be taken back, so the Owner should look before trying again.
  const unsure =
    write && (error instanceof NetworkError || (error instanceof ApiError && error.status >= 500));
  if (unsure) {
    return (
      <FormErrorBanner message="We couldn't tell if that was saved. Open the lease and check before trying again.">
        <WayOut to={`/leases/${lease.id}`}>Open the lease</WayOut>
      </FormErrorBanner>
    );
  }
  return (
    <FormErrorBanner message={errorText(error)}>
      {error instanceof ApiError && <WayOutOf code={error.code} lease={lease} />}
    </FormErrorBanner>
  );
}

function WayOutOf({ code, lease }: { code: string | undefined; lease: LeaseDetail }) {
  switch (code) {
    case 'TERM_ENDED':
    case 'RENEWAL_NOT_DUE':
      return <WayOut to={`/leases/${lease.id}/edit`}>Edit the draft</WayOut>;
    case 'NO_PRIMARY_TENANT':
      return <WayOut to={`/leases/${lease.id}/tenants`}>Change tenants</WayOut>;
    case 'FLAT_OCCUPIED':
      return <WayOut to={`/flats/${lease.flat.id}`}>Open the flat</WayOut>;
    default:
      return null;
  }
}

function WayOut({ to, children }: { to: string; children: string }) {
  return (
    <div className="mt-2">
      <ButtonLink to={to} variant="outline" size="sm">
        {children}
      </ButtonLink>
    </div>
  );
}
