import { Link, useLocation } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useMyInvoices } from '@/api/myInvoices';
import { currentLease, useMyLeases, type MyLease } from '@/api/myLeases';
import { useMyPayments } from '@/api/myPayments';
import { ButtonLink } from '@/components/ButtonLink';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { PageHeading } from '@/components/PageHeading';
import { StatusBadge } from '@/components/StatusBadge';
import { useAuth } from '@/lib/auth';
import { formatPaise } from '@/lib/money';
import { noticeFrom } from '@/lib/routeNotice';
import { InvoiceCards } from './InvoiceCards';
import { PaymentCards } from './PaymentCards';
import { PaidInvoice } from './PaidInvoice';
import { leaseDatesText, placeText } from './portalText';

// A tenant's first screen: what's due, and the flat they live in.
export default function MyHomePage() {
  const { state } = useAuth();
  const location = useLocation();
  const name = state.status === 'signedIn' ? state.user.name : '';

  return (
    <section className="space-y-6">
      <PageHeading>{`Welcome, ${name}`}</PageHeading>
      <DoneNotice message={noticeFrom(location.state)} />
      <ToPay />
      <MyLeases />
      <LastPayments />
    </section>
  );
}

// The error comes first in both: an old amount after a failed read would say something we don't
// know.
function ToPay() {
  const unpaid = useMyInvoices({ unpaid: true });
  const invoices = allItems(unpaid.data);
  // With another page to come, the sum of this one would be too low: no sum then.
  const totalPaise = unpaid.hasNextPage
    ? null
    : invoices.reduce((sum, { balancePaise }) => sum + balancePaise, 0);

  return (
    <section className="space-y-3">
      <h2 className="font-medium">To pay</h2>
      {unpaid.isError ? (
        <LoadError
          what="what is due"
          error={unpaid.error}
          onRetry={() => void unpaid.refetch()}
          retrying={unpaid.isFetching}
        />
      ) : unpaid.data === undefined ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : invoices.length === 0 ? (
        <p className="text-muted-foreground">Nothing to pay right now.</p>
      ) : (
        <>
          {totalPaise !== null && invoices.length > 1 && (
            <p>
              <strong className="tabular-nums">{formatPaise(totalPaise)}</strong> on{' '}
              {invoices.length} invoices
            </p>
          )}
          <InvoiceCards invoices={invoices} showPlace={false} />
          {unpaid.hasNextPage && (
            <ButtonLink to="/my/invoices?view=unpaid" variant="outline" size="sm">
              See all of them
            </ButtonLink>
          )}
        </>
      )}
    </section>
  );
}

function MyLeases() {
  const leases = useMyLeases();
  if (leases.isError || leases.data === undefined) {
    return leases.isError ? (
      <LoadError
        what="your lease"
        error={leases.error}
        onRetry={() => void leases.refetch()}
        retrying={leases.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading…</p>
    );
  }
  const current = currentLease(leases.data);
  const earlier = leases.data.filter((lease) => lease !== current);
  return (
    <>
      <section className="space-y-3">
        <h2 className="font-medium">Your home</h2>
        {current === undefined ? (
          <p className="text-muted-foreground">You have no lease right now.</p>
        ) : (
          <LeaseCard lease={current} />
        )}
      </section>
      {earlier.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-medium">Your other leases</h2>
          <ul className="space-y-3">
            {earlier.map((lease) => (
              <li key={lease.id}>
                <LeaseCard lease={lease} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function LastPayments() {
  const payments = useMyPayments({ limit: 3 });
  const items = allItems(payments.data);
  return (
    <section className="space-y-3">
      <h2 className="font-medium">Last payments</h2>
      {payments.isError ? (
        <LoadError
          what="the last payments"
          error={payments.error}
          onRetry={() => void payments.refetch()}
          retrying={payments.isFetching}
        />
      ) : payments.data === undefined ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">No payments yet.</p>
      ) : (
        <>
          <PaymentCards
            payments={items}
            about={(payment) => <PaidInvoice invoice={payment.invoice} />}
          />
          <ButtonLink to="/my/payments" variant="outline" size="sm">
            All payments
          </ButtonLink>
        </>
      )}
    </section>
  );
}

function LeaseCard({ lease }: { lease: MyLease }) {
  return (
    <div className="space-y-2 rounded-xl p-4 ring-1 ring-foreground/10">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Link to={`/my/leases/${lease.id}`} className="font-medium underline">
          {placeText(lease)}
        </Link>
        <StatusBadge kind="lease" status={lease.status} />
      </div>
      <p className="text-sm text-muted-foreground">
        {leaseDatesText(lease)}. {formatPaise(lease.monthlyRentPaise)} a month.
      </p>
    </div>
  );
}
