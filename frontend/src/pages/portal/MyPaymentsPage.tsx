import { allItems } from '@/api/common';
import { useMyPayments } from '@/api/myPayments';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { PageHeading } from '@/components/PageHeading';
import { ViewNav } from '@/components/ViewNav';
import { useAddressFilters } from '@/lib/useAddressFilters';
import { LeaseFilter } from './LeaseFilter';
import { PaidInvoice } from './PaidInvoice';
import { PaymentCards } from './PaymentCards';
import { ReceiptButton } from './ReceiptButton';

const VIEWS = [
  { name: 'all', label: "Everybody's" },
  { name: 'mine', label: 'Mine' },
] as const;

// GET /me/payments: every payment on every lease they're on, newest first.
export default function MyPaymentsPage() {
  const { params, oneOf, hrefWith } = useAddressFilters();
  const view = oneOf('view', ['mine']) ?? 'all';
  const leaseId = params.get('leaseId') ?? undefined;
  const payments = useMyPayments({
    ...(view === 'mine' ? { mine: true } : {}),
    ...(leaseId === undefined ? {} : { leaseId }),
  });
  const items = allItems(payments.data);

  return (
    <section className="space-y-4">
      <PageHeading>Payments</PageHeading>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ViewNav
          label="Whose payments"
          views={VIEWS}
          current={view}
          hrefOf={(name) => hrefWith({ view: name === 'all' ? null : name })}
        />
        <LeaseFilter />
      </div>
      {payments.data === undefined ? (
        payments.isError ? (
          <LoadError
            what="the payments"
            error={payments.error}
            onRetry={() => void payments.refetch()}
            retrying={payments.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading…</p>
        )
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">
          {view === 'mine' ? "You haven't paid anything yet." : 'No payments yet.'}
        </p>
      ) : (
        <>
          <PaymentCards
            payments={items}
            about={(payment) => <PaidInvoice invoice={payment.invoice} />}
            actions={(payment) => <ReceiptButton payment={payment} />}
          />
          <LoadMore {...payments} />
        </>
      )}
    </section>
  );
}
