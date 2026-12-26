import { Link, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useTenants, type TenantListItem } from '@/api/tenants';
import { ButtonLink } from '@/components/ButtonLink';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatPhone } from '@/lib/phone';

// GET /tenants, page by page. The search and "Show archived" are in the address, so a link
// can open the list on one person (NewTenantPage does, for an email already taken).
export default function TenantsPage() {
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const archived = params.get('archived') === 'true';
  const list = useTenants({ search, archived });
  const tenants = allItems(list.data);

  function show(next: { search: string; archived: boolean }) {
    setParams({
      ...(next.search === '' ? {} : { search: next.search }),
      ...(next.archived ? { archived: 'true' } : {}),
    });
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">Tenants</h1>
        <ButtonLink to="/tenants/new" size="sm">
          Add tenant
        </ButtonLink>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <form
          role="search"
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const typed = new FormData(e.currentTarget).get('search');
            show({ search: typeof typed === 'string' ? typed.trim() : '', archived });
          }}
        >
          {/* The browser keeps what is typed until Search is pressed (an uncontrolled input);
              `key` starts it afresh when the address changes the search, as Back does. */}
          <Input
            key={search}
            name="search"
            type="search"
            aria-label="Search by name, email or phone"
            placeholder="Name, email or phone"
            maxLength={100}
            defaultValue={search}
            className="w-64"
          />
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => show({ search, archived: e.target.checked })}
          />
          Show archived
        </label>
      </div>

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the tenants"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading tenants…</p>
        )
      ) : tenants.length === 0 ? (
        <p className="text-muted-foreground">
          {search !== ''
            ? `Nobody matches "${search}"${archived ? '' : ' among current tenants. Tick Show archived to look there too'}.`
            : archived
              ? 'No tenants yet. Add your first one.'
              : 'No tenants to show. Add one, or tick Show archived to see archived ones.'}
        </p>
      ) : (
        <TenantTable tenants={tenants} />
      )}

      <LoadMore {...list} />
    </section>
  );
}

function TenantTable({ tenants }: { tenants: TenantListItem[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Contact</TableHead>
          <TableHead>Lives in</TableHead>
          <TableHead>Login</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {tenants.map((tenant) => (
          <TableRow key={tenant.id}>
            <TableCell>
              <Link to={`/tenants/${tenant.id}`} className="font-medium underline">
                {tenant.name}
              </Link>
              {tenant.archivedAt !== null && (
                <Badge variant="outline" className="ml-2">
                  Archived
                </Badge>
              )}
            </TableCell>
            <TableCell>
              {tenant.email}
              {tenant.phone !== null && (
                <span className="block text-xs text-muted-foreground">
                  {formatPhone(tenant.phone)}
                </span>
              )}
            </TableCell>
            <TableCell>
              {tenant.liveLeases.length === 0
                ? '—'
                : tenant.liveLeases.map((lease) => (
                    <span key={lease.id} className="block">
                      <Link to={`/flats/${lease.flat.id}`} className="underline">
                        {lease.flat.number}, {lease.building.name}
                      </Link>
                      {lease.status === 'NOTICE' && (
                        <>
                          {' '}
                          <StatusBadge kind="lease" status={lease.status} />
                        </>
                      )}
                    </span>
                  ))}
            </TableCell>
            <TableCell>
              <StatusBadge kind="account" status={tenant.accountStatus} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
