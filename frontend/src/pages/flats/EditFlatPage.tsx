import { Link, useNavigate, useParams } from 'react-router-dom';
import { useFlat, useUpdateFlat, type Flat } from '@/api/property';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { ApiError } from '@/lib/api';
import { pickChanged } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { FlatForm } from './FlatForm';
import { flatInputsOf } from './flatValues';

// PATCH /flats/:id with only the changed fields, then back to the flat's page.
export default function EditFlatPage() {
  const { id = '' } = useParams();
  const detail = useFlat(id);

  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return <RecordNotFound what="flat" listPath="/flats" listName="Flats" />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Edit flat</h1>
      {detail.data !== undefined ? (
        detail.data.flat.archivedAt !== null ? (
          <Alert>
            <AlertDescription>
              <p>This flat is archived, so it can't be changed. Unarchive it first.</p>
              <Link to={`/flats/${id}`} className="underline">
                Back to flat {detail.data.flat.number}
              </Link>
            </AlertDescription>
          </Alert>
        ) : (
          <EditForm flat={detail.data.flat} />
        )
      ) : detail.isError ? (
        <LoadError
          what="this flat"
          error={detail.error}
          onRetry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the flat…</p>
      )}
    </section>
  );
}

function EditForm({ flat }: { flat: Flat }) {
  const navigate = useNavigate();
  const update = useUpdateFlat(flat.id);
  const to = `/flats/${flat.id}`;
  return (
    <FlatForm
      defaultValues={flatInputsOf(flat)}
      requireChange
      submitLabel="Save changes"
      pendingText="Saving…"
      cancelTo={to}
      save={async (values, changed) => {
        const saved = await update.mutateAsync(pickChanged(values, changed));
        const state: NoticeState = {
          notice: `Saved flat ${saved.flat.number}.`,
          warnings: saved.warnings,
        };
        navigate(to, { state });
      }}
    />
  );
}
