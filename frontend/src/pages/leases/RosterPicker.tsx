import { useState } from 'react';
import { allItems } from '@/api/common';
import type { Roster } from '@/api/leases';
import { useTenants } from '@/api/tenants';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { MAX_CO_TENANTS } from './leaseValues';

export interface RosterErrors {
  primaryTenantId?: { message?: string };
  coTenantIds?: ({ message?: string } | undefined)[] | { message?: string };
}

// Who is on the lease: one primary tenant (the invoices are addressed to them) and up to 9
// others. The first person added is the primary; "Make primary" swaps. People are found with
// GET /tenants?search, archived ones left out (the server would refuse them).
//
// The form holds ids, as the API takes them; `names` remembers what to call each one, filled
// as people are added. A refusal about one person (they were archived meanwhile) comes back
// at `primaryTenantId` or `coTenantIds.1`, and shows beside that person.
export function RosterPicker({
  roster,
  onChange,
  knownNames = {},
  errors,
}: {
  roster: Roster;
  onChange: (roster: Roster) => void;
  knownNames?: Record<string, string>; // of the people already on the lease
  errors: RosterErrors;
}) {
  const [names, setNames] = useState(knownNames);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const found = useTenants({ search, archived: false });

  const ids = roster.primaryTenantId === '' ? [] : [roster.primaryTenantId, ...roster.coTenantIds];
  const full = ids.length > MAX_CO_TENANTS;
  const offered = allItems(found.data).filter((tenant) => !ids.includes(tenant.id));

  // The first id is the primary tenant.
  const set = ([primaryTenantId = '', ...coTenantIds]: string[]) =>
    onChange({ primaryTenantId, coTenantIds });

  function errorOf(index: number): string | undefined {
    if (index === 0) {
      return errors.primaryTenantId?.message;
    }
    return Array.isArray(errors.coTenantIds) ? errors.coTenantIds[index - 1]?.message : undefined;
  }

  function runSearch() {
    if (typed.trim() === search) {
      void found.refetch(); // the same words again: someone may have been added meanwhile
    }
    setSearch(typed.trim());
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">Tenants</legend>
      {ids.length === 0 ? (
        <>
          <p className="text-sm text-muted-foreground">
            Nobody yet. The first person you add is the primary tenant, who the invoices are
            addressed to.
          </p>
          <FieldError errors={[errors.primaryTenantId]} />
        </>
      ) : (
        <ul className="divide-y rounded-lg border" aria-label="On this lease">
          {ids.map((id, index) => {
            const name = names[id] ?? 'Tenant';
            const error = errorOf(index);
            return (
              <li key={id} className="space-y-1 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mr-auto text-sm font-medium">{name}</span>
                  {index === 0 ? (
                    <Badge variant="secondary">Primary tenant</Badge>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Make ${name} primary`}
                      onClick={() => set([id, ...ids.filter((other) => other !== id)])}
                    >
                      Make primary
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${name}`}
                    onClick={() => set(ids.filter((other) => other !== id))}
                  >
                    Remove
                  </Button>
                </div>
                {error !== undefined && <FieldError>{error}</FieldError>}
              </li>
            );
          })}
        </ul>
      )}

      {full ? (
        <p className="text-sm text-muted-foreground">
          That's 10 people, the most one lease can have.
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex gap-2">
            {/* Inside another form, so not a form of its own: Enter searches here. */}
            <Input
              type="search"
              aria-label="Find a tenant by name, email or phone"
              placeholder="Name, email or phone"
              maxLength={100}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runSearch();
                }
              }}
            />
            <Button type="button" variant="outline" onClick={runSearch}>
              Search
            </Button>
          </div>
          {found.data === undefined ? (
            found.isError ? (
              <LoadError
                what="the tenants"
                error={found.error}
                onRetry={() => void found.refetch()}
                retrying={found.isFetching}
              />
            ) : (
              <p className="text-sm text-muted-foreground">Loading tenants…</p>
            )
          ) : offered.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {search === '' ? 'No other tenants.' : `Nobody else matches "${search}".`}
            </p>
          ) : (
            <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border" aria-label="Found">
              {offered.map((tenant) => (
                <li key={tenant.id} className="flex items-center gap-2 px-3 py-2">
                  <span className="mr-auto text-sm">
                    {tenant.name}
                    <span className="block text-xs text-muted-foreground">
                      {tenant.email}
                      {tenant.liveLeases.map(
                        (lease) => ` · lives in ${lease.flat.number}, ${lease.building.name}`,
                      )}
                    </span>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Add ${tenant.name}`}
                    onClick={() => {
                      setNames({ ...names, [tenant.id]: tenant.name });
                      set([...ids, tenant.id]);
                    }}
                  >
                    Add
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <LoadMore {...found} />
          <p className="text-xs text-muted-foreground">
            Not here?{' '}
            <a href="/tenants/new" target="_blank" rel="noreferrer" className="underline">
              Add them in a new tab
            </a>
            , then search again.
          </p>
        </div>
      )}
    </fieldset>
  );
}
