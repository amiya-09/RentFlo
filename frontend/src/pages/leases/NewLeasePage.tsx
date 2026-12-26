import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useCreateLease } from '@/api/leases';
import { useAllFlats } from '@/api/property';
import { LoadError } from '@/components/LoadError';
import type { NoticeState } from '@/lib/routeNotice';
import { LeaseForm } from './LeaseForm';
import { newLeaseInputs, newLeaseOf } from './leaseValues';

// POST /leases: a draft, then its page. ?flatId= (a flat's "New lease") chooses the flat.
export default function NewLeasePage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const flats = useAllFlats();
  const create = useCreateLease();
  const flat = flats.data?.find(({ id }) => id === params.get('flatId'));

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">New lease</h1>
      <p className="text-sm text-muted-foreground">
        This makes a draft. Nothing is billed and nobody is invited until you activate it.
      </p>
      {flats.data === undefined ? (
        flats.isError ? (
          <LoadError
            what="the flats"
            error={flats.error}
            onRetry={() => void flats.refetch()}
            retrying={flats.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading the flats…</p>
        )
      ) : flats.data.length === 0 ? (
        <p>
          There are no flats yet.{' '}
          <Link to="/flats/new" className="underline">
            Add a flat first
          </Link>
          .
        </p>
      ) : (
        <LeaseForm
          defaultValues={newLeaseInputs(flat)}
          flats={flats.data}
          submitLabel="Save draft"
          pendingText="Saving…"
          cancelTo="/leases"
          save={async (values) => {
            const { lease, warnings } = await create.mutateAsync(newLeaseOf(values));
            const state: NoticeState = {
              notice: 'Saved the draft. Check it, then activate it when the terms are agreed.',
              warnings,
            };
            navigate(`/leases/${lease.id}`, { state });
          }}
        />
      )}
    </section>
  );
}
