import { Link } from 'react-router-dom';
import { allItems } from '@/api/common';
import {
  OFFLINE_METHODS,
  PAYMENT_METHOD_LABEL,
  usePayments,
  type PaymentMethod,
} from '@/api/payments';
import { useAllBuildings } from '@/api/property';
import { DateInput } from '@/components/DateInput';
import { FilterSelect } from '@/components/FilterSelect';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { ViewNav } from '@/components/ViewNav';
import { Field, FieldLabel } from '@/components/ui/field';
import { isIsoDate } from '@/lib/dates';
import { useAddressFilters } from '@/lib/useAddressFilters';
import { PaymentActions } from './PaymentActions';
import { PaymentTable } from './PaymentTable';
import { PAYMENT_VIEWS } from './paymentViews';

const METHODS: readonly PaymentMethod[] = [
  ...OFFLINE_METHODS,
  'RAZORPAY',
  'DEPOSIT_ADJUSTMENT',
  'CREDIT',
];

// GET /payments, newest first. The view and the filters are in the address.
export default function PaymentsPage() {
  const { params, set, oneOf } = useAddressFilters();
  const buildings = useAllBuildings();
  const view = PAYMENT_VIEWS.find(({ name }) => name === params.get('view')) ?? PAYMENT_VIEWS[0];
  const method = oneOf('method', METHODS);
  const from = dayOf(params.get('from'));
  const to = dayOf(params.get('to'));
  const backwards = from !== undefined && to !== undefined && from > to;
  const buildingId = params.get('buildingId') ?? undefined;
  const leaseId = params.get('leaseId') ?? undefined;
  const list = usePayments({
    ...view.filters,
    method,
    from,
    to: backwards ? undefined : to, // the API would refuse it; the field says why
    buildingId,
    leaseId,
  });
  const payments = allItems(list.data);
  const filtered = [method, from, to, buildingId, leaseId].some((value) => value !== undefined);

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Payments</h1>
      <p className="text-sm text-muted-foreground">
        To record a payment, open its{' '}
        <Link to="/invoices" className="underline">
          invoice
        </Link>
        .
      </p>
      <ViewNav
        label="Which payments"
        views={PAYMENT_VIEWS}
        current={view.name}
        hrefOf={(name) => {
          const next = new URLSearchParams(params);
          next.set('view', name);
          return `/payments?${next}`;
        }}
      />
      {leaseId !== undefined && (
        <p className="text-sm">
          Only the payments of{' '}
          <Link to={`/leases/${leaseId}`} className="underline">
            one lease
          </Link>
          .{' '}
          <Link to={`/payments?view=${view.name}`} className="underline">
            Show every lease
          </Link>
        </p>
      )}

      <div className="flex flex-wrap items-end gap-4">
        <Field className="w-auto">
          <FieldLabel htmlFor="from">Received from</FieldLabel>
          <DateInput
            id="from"
            value={params.get('from') ?? ''}
            onChange={(e) => set({ from: e.target.value === '' ? null : e.target.value })}
          />
        </Field>
        <Field className="w-auto">
          <FieldLabel htmlFor="to">to</FieldLabel>
          <DateInput
            id="to"
            value={params.get('to') ?? ''}
            aria-invalid={backwards}
            onChange={(e) => set({ to: e.target.value === '' ? null : e.target.value })}
          />
        </Field>
        <FilterSelect
          label="How"
          any="Any way"
          value={method ?? null}
          options={METHODS.map((value) => ({ value, label: PAYMENT_METHOD_LABEL[value] }))}
          onChange={(value) => set({ method: value })}
        />
        <FilterSelect
          label="Building"
          any="Any building"
          value={buildingId ?? null}
          options={(buildings.data ?? []).map(({ id, name }) => ({ value: id, label: name }))}
          onChange={(value) => set({ buildingId: value })}
        />
      </div>
      {backwards && (
        <p className="text-sm text-destructive">
          The last day is before the first, so it's ignored.
        </p>
      )}

      <PaymentActions>
        {(act) =>
          list.data === undefined ? (
            list.isError ? (
              <LoadError
                what="the payments"
                error={list.error}
                onRetry={() => void list.refetch()}
                retrying={list.isFetching}
              />
            ) : (
              <p className="text-muted-foreground">Loading payments…</p>
            )
          ) : payments.length === 0 ? (
            <p className="text-muted-foreground">
              {filtered ? 'No payments match these filters.' : view.empty}
            </p>
          ) : (
            <PaymentTable payments={payments} show="all" act={act} />
          )
        }
      </PaymentActions>

      <LoadMore {...list} />
    </section>
  );
}

// A day in the address, unless it isn't one yet (a year half typed is "0002-12-20").
function dayOf(value: string | null): string | undefined {
  return value !== null && isIsoDate(value) && value >= '2000' ? value : undefined;
}
