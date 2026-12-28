import { useMyInvoices } from '@/api/myInvoices';
import { allItems } from '@/api/common';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { PageHeading } from '@/components/PageHeading';
import { ViewNav } from '@/components/ViewNav';
import { useAddressFilters } from '@/lib/useAddressFilters';
import { InvoiceCards } from './InvoiceCards';
import { LeaseFilter } from './LeaseFilter';

const VIEWS = [
  { name: 'all', label: 'All' },
  { name: 'unpaid', label: 'To pay' },
] as const;

// GET /me/invoices: every invoice of every lease they're on, newest first.
export default function MyInvoicesPage() {
  const { params, oneOf } = useAddressFilters();
  const view = oneOf('view', ['unpaid']) ?? 'all';
  const leaseId = params.get('leaseId') ?? undefined;
  const invoices = useMyInvoices({
    ...(view === 'unpaid' ? { unpaid: true } : {}),
    ...(leaseId === undefined ? {} : { leaseId }),
  });
  const items = allItems(invoices.data);
  const hrefOf = (name: string) => {
    const next = new URLSearchParams(params);
    if (name === 'all') {
      next.delete('view');
    } else {
      next.set('view', name);
    }
    return `/my/invoices?${next.toString()}`;
  };

  return (
    <section className="space-y-4">
      <PageHeading>Invoices</PageHeading>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ViewNav label="Which invoices" views={VIEWS} current={view} hrefOf={hrefOf} />
        <LeaseFilter />
      </div>
      {invoices.data === undefined ? (
        invoices.isError ? (
          <LoadError
            what="your invoices"
            error={invoices.error}
            onRetry={() => void invoices.refetch()}
            retrying={invoices.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading…</p>
        )
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">
          {view === 'unpaid' ? 'Nothing to pay right now.' : 'No invoices yet.'}
        </p>
      ) : (
        <>
          <InvoiceCards invoices={items} showPlace={leaseId === undefined} />
          <LoadMore {...invoices} />
        </>
      )}
    </section>
  );
}
