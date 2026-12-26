import type { LeaseDetail } from '@/api/leases';
import { useCheckDepositPayments } from '@/api/payments';
import { useSettings } from '@/api/settings';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ApiError, NetworkError } from '@/lib/api';
import { formatDateTime } from '@/lib/dates';
import { errorText } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';
import { checkedText } from './leaseText';
import { isRefusal } from './previews';

// Why a lease can't be activated, ended or changed: the server's message, and the way out when
// its code has one. One place for a refused preview and a refused write. The preview's comes
// first: it was read again after the write was refused, so it's the newer answer.
//
// Always rendered, also with nothing to show, so what a payment check found stays on screen
// after the refusal it cleared has gone.
export function LeaseRefusal({
  previewError = null,
  writeError,
  lease,
  onChecked,
}: {
  previewError?: unknown;
  writeError: unknown;
  lease: LeaseDetail;
  onChecked?: () => void; // a payment check worked: forget the refused write
}) {
  // The deposit invoice in the way is the current lease's; when activating a renewal draft,
  // that's the lease it renews.
  const check = useCheckDepositPayments(
    lease.status === 'DRAFT' ? (lease.previousLease?.id ?? lease.id) : lease.id,
  );
  const settings = useSettings();
  const waitSeconds = useRetryAfter(check.error);

  const timeOf = (iso: string | null) =>
    iso === null || settings.data === undefined
      ? null
      : formatDateTime(iso, settings.data.timezone);
  const refusal = isRefusal(previewError) ? previewError : writeError;

  return (
    <>
      {check.data !== undefined && (
        <Alert role="status">
          <AlertDescription>
            {check.data.length === 0
              ? 'No payment is in progress any more.'
              : check.data.map((checked) => (
                  <p key={checked.payment.id}>
                    {checkedText(checked, timeOf(checked.releasableAt))}
                  </p>
                ))}
          </AlertDescription>
        </Alert>
      )}
      {/* No answer, or a 5xx, from a write: it may have happened. These writes issue numbered
          documents and can't be taken back, so the Owner should look before trying again. */}
      {refusal === writeError && isUnsure(writeError) ? (
        <FormErrorBanner message="We couldn't tell if that was saved. Open the lease and check before trying again.">
          <WayOut to={`/leases/${lease.id}`}>Open the lease</WayOut>
        </FormErrorBanner>
      ) : (
        <FormErrorBanner message={refusal === null ? null : errorText(refusal)}>
          {refusal instanceof ApiError &&
            (refusal.code === 'PAYMENT_IN_PROGRESS' ? (
              <div className="mt-2 space-y-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={check.isPending || waitSeconds > 0}
                  onClick={() => check.mutate(undefined, { onSuccess: onChecked })}
                >
                  {waitSeconds > 0
                    ? `Try again in ${waitSeconds} s`
                    : check.isPending
                      ? 'Asking Razorpay…'
                      : 'Check payment'}
                </Button>
                {check.isError && <p>{errorText(check.error)}</p>}
              </div>
            ) : (
              <WayOutOf code={refusal.code} lease={lease} />
            ))}
        </FormErrorBanner>
      )}
    </>
  );
}

function isUnsure(error: unknown): boolean {
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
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
    case 'RENEWAL_DRAFT_EXISTS':
      return lease.renewedBy === null ? null : (
        <WayOut to={`/leases/${lease.renewedBy.id}`}>Open the renewal draft</WayOut>
      );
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
