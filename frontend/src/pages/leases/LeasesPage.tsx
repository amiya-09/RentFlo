import { Link, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useLeases } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { LeaseTable } from '@/components/LeaseTable';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { cn } from '@/lib/utils';
import { LEASE_VIEWS } from './leaseViews';

// GET /leases, one view at a time. The view is in the address (?view=), so the dashboard's
// counts (piece 51) can link straight to the leases they count.
export default function LeasesPage() {
  const [params] = useSearchParams();
  const view = LEASE_VIEWS.find(({ name }) => name === params.get('view')) ?? LEASE_VIEWS[0];
  const list = useLeases(view.filters);
  const leases = allItems(list.data);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">Leases</h1>
        <ButtonLink to="/leases/new" size="sm">
          New lease
        </ButtonLink>
      </div>
      <nav aria-label="Which leases" className="flex flex-wrap gap-1">
        {LEASE_VIEWS.map(({ name, label }) => (
          <Link
            key={name}
            to={name === 'all' ? '/leases' : `/leases?view=${name}`}
            aria-current={name === view.name ? 'page' : undefined}
            className={cn(
              'rounded-lg px-3 py-1.5 text-sm hover:bg-muted',
              name === view.name && 'bg-muted font-medium',
            )}
          >
            {label}
          </Link>
        ))}
      </nav>

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the leases"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading leases…</p>
        )
      ) : leases.length === 0 ? (
        <p className="text-muted-foreground">{view.empty}</p>
      ) : (
        <LeaseTable leases={leases} show="both" />
      )}

      <LoadMore {...list} />
    </section>
  );
}
