import { Link, useNavigate, useParams } from 'react-router-dom';
import { useBuilding, useUpdateBuilding, type Building } from '@/api/property';
import { LoadError } from '@/components/LoadError';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { ApiError } from '@/lib/api';
import type { NoticeState } from '@/lib/routeNotice';
import { BuildingForm } from './BuildingForm';
import { buildingChangesOf, buildingValuesOf } from './buildingValues';
import { BuildingNotFound } from './BuildingNotFound';

// PATCH /buildings/:id with only the fields the Owner changed (as Settings, piece 40), then
// back to the building's page.
export default function EditBuildingPage() {
  const { id = '' } = useParams();
  const detail = useBuilding(id);

  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return <BuildingNotFound />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Edit building</h1>
      {detail.data !== undefined ? (
        detail.data.building.archivedAt !== null ? (
          <Alert>
            <AlertDescription>
              <p>This building is archived, so it can't be changed. Unarchive it first.</p>
              <Link to={`/buildings/${id}`} className="underline">
                Back to {detail.data.building.name}
              </Link>
            </AlertDescription>
          </Alert>
        ) : (
          <EditForm building={detail.data.building} />
        )
      ) : detail.isError ? (
        <LoadError
          what="this building"
          error={detail.error}
          onRetry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the building…</p>
      )}
    </section>
  );
}

function EditForm({ building }: { building: Building }) {
  const navigate = useNavigate();
  const update = useUpdateBuilding(building.id);
  const to = `/buildings/${building.id}`;

  return (
    <BuildingForm
      defaultValues={buildingValuesOf(building)}
      requireChange
      submitLabel="Save changes"
      pendingText="Saving…"
      cancelTo={to}
      save={async (values, changed) => {
        const saved = await update.mutateAsync(buildingChangesOf(values, changed));
        const state: NoticeState = { notice: `Saved ${saved.name}.` };
        navigate(to, { state });
      }}
    />
  );
}
