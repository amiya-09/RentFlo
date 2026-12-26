import { Link } from 'react-router-dom';
import { allItems } from '@/api/common';
import { INVOICE_TYPE_LABEL, INVOICE_TYPES, useInvoices } from '@/api/invoices';
import { useAllBuildings } from '@/api/property';
import { useSettings } from '@/api/settings';
import { INVOICE_STATUSES } from '@/api/statuses';
import { FilterSelect } from '@/components/FilterSelect';
import { InvoiceTable } from '@/components/InvoiceTable';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { statusLabel } from '@/components/statusLabels';
import { addMonths, formatMonth, monthsFrom, todayIn } from '@/lib/dates';
import { useAddressFilters } from '@/lib/useAddressFilters';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

// GET /invoices, newest first, page by page. Every filter is in the address, so a lease's "See
// all" and the dashboard's counts (piece 51) are links to this page.
export default function InvoicesPage() {
  const { params, set, oneOf } = useAddressFilters();
  const buildings = useAllBuildings();
  const settings = useSettings();

  const status = oneOf('status', INVOICE_STATUSES);
  const type = oneOf('type', INVOICE_TYPES);
  const overdue = params.get('overdue') === 'true';
  const askedMonth = params.get('month') ?? '';
  const month = MONTH.test(askedMonth) ? askedMonth : null;
  const buildingId = params.get('buildingId');
  const leaseId = params.get('leaseId');
  const list = useInvoices({
    status,
    type,
    overdue: overdue ? true : undefined,
    month: month ?? undefined,
    buildingId: buildingId ?? undefined,
    leaseId: leaseId ?? undefined,
  });
  const invoices = allItems(list.data);
  const filtered = [...params.keys()].length > 0;

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Invoices</h1>
      {leaseId !== null && (
        <p className="text-sm">
          Only the invoices of{' '}
          <Link to={`/leases/${leaseId}`} className="underline">
            one lease
          </Link>
          .{' '}
          <Link to="/invoices" className="underline">
            Show every lease
          </Link>
        </p>
      )}

      <div className="flex flex-wrap items-end gap-4">
        <FilterSelect
          label="Status"
          any="Any status"
          value={status ?? null}
          options={INVOICE_STATUSES.map((value) => ({
            value,
            label: statusLabel({ kind: 'invoice', status: value }),
          }))}
          onChange={(value) => set({ status: value })}
        />
        <FilterSelect
          label="For"
          any="Anything"
          value={type ?? null}
          options={INVOICE_TYPES.map((value) => ({ value, label: INVOICE_TYPE_LABEL[value] }))}
          onChange={(value) => set({ type: value })}
        />
        <FilterSelect
          label="Rent for"
          any="Any month"
          value={month}
          options={monthOptions(
            settings.data === undefined ? null : todayIn(settings.data.timezone),
            month,
          )}
          onChange={(value) => set({ month: value })}
        />
        <FilterSelect
          label="Building"
          any="Any building"
          value={buildingId}
          options={(buildings.data ?? []).map(({ id, name }) => ({ value: id, label: name }))}
          onChange={(value) => set({ buildingId: value })}
        />
        <label className="flex items-center gap-2 pb-1.5 text-sm">
          <input
            type="checkbox"
            checked={overdue}
            onChange={(e) => set({ overdue: e.target.checked ? 'true' : null })}
          />
          Overdue only
        </label>
      </div>

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the invoices"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading invoices…</p>
        )
      ) : invoices.length === 0 ? (
        <p className="text-muted-foreground">
          {filtered
            ? 'No invoices match these filters.'
            : 'No invoices yet. Activating a lease bills the first ones.'}
        </p>
      ) : (
        <InvoiceTable invoices={invoices} show="all" />
      )}

      <LoadMore {...list} />
    </section>
  );
}

// The last two years, newest first, and the month in the address if it's an older one. Just that
// one until the Owner's time zone, and so today, is known.
function monthOptions(today: string | null, chosen: string | null) {
  const months =
    today === null ? [] : monthsFrom(addMonths(today, -23).slice(0, 7), today.slice(0, 7));
  if (chosen !== null && !months.includes(chosen)) {
    months.push(chosen);
  }
  return months
    .sort()
    .reverse()
    .map((value) => ({ value, label: formatMonth(value) }));
}
