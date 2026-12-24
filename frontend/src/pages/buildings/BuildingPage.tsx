import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  useArchiveBuilding,
  useBuilding,
  useDeleteBuilding,
  useUnarchiveBuilding,
  type BuildingDetail,
} from '@/api/property';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { noticeFrom, type NoticeState } from '@/lib/routeNotice';
import { plural } from '@/lib/text';
import { BuildingNotFound } from './BuildingNotFound';
import { FloorsSection } from './FloorsSection';
import { addressOf } from './names';

// GET /buildings/:id: the building, what can be done with it, and its floors.
export default function BuildingPage() {
  const { id = '' } = useParams();
  const detail = useBuilding(id);

  // Checked first, even with an older copy cached: a building deleted since (in another
  // tab, or before pressing Back) must not show as if it were still there.
  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return <BuildingNotFound />;
  }
  if (detail.data === undefined) {
    return detail.isError ? (
      <LoadError
        what="this building"
        error={detail.error}
        onRetry={() => void detail.refetch()}
        retrying={detail.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the building…</p>
    );
  }
  // `key`: another building is another page, starting without this one's notice or dialogs.
  return <BuildingView key={id} detail={detail.data} />;
}

type Dialog = 'archive' | 'unarchive' | 'delete' | null;

function BuildingView({ detail }: { detail: BuildingDetail }) {
  const { building, floors } = detail;
  const archived = building.archivedAt !== null;
  const navigate = useNavigate();
  const location = useLocation();
  // Starts with what the previous page handed over ("Added …", "Saved …"), then shows the
  // result of each action taken here.
  const [notice, setNotice] = useState(() => noticeFrom(location.state));
  const [dialog, setDialog] = useState<Dialog>(null);
  const archive = useArchiveBuilding();
  const unarchive = useUnarchiveBuilding();
  const remove = useDeleteBuilding();

  // Opening a dialog clears the last notice: it was about the previous action.
  function open(next: Dialog) {
    setNotice(null);
    setDialog(next);
  }
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) {
      setDialog(null);
    }
  };

  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <p className="text-sm">
          <Link to="/buildings" className="underline">
            Buildings
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">{building.name}</h1>
          {archived && <Badge variant="outline">Archived</Badge>}
        </div>
        <p className="text-muted-foreground">{addressOf(building)}</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {archived ? (
          <Button variant="outline" onClick={() => open('unarchive')}>
            Unarchive
          </Button>
        ) : (
          <>
            <Link
              to={`/buildings/${building.id}/edit`}
              className={buttonVariants({ variant: 'outline' })}
            >
              Edit
            </Link>
            <Button variant="outline" onClick={() => open('archive')}>
              Archive
            </Button>
          </>
        )}
        <Button variant="ghost" className="text-destructive" onClick={() => open('delete')}>
          Delete
        </Button>
      </div>

      <DoneNotice message={notice} />

      <FloorsSection building={building} floors={floors} onNotice={setNotice} />

      <ConfirmDialog
        open={dialog === 'archive'}
        onOpenChange={onOpenChange}
        title={`Archive ${building.name}?`}
        description="Its floors and flats are archived with it. Archived records leave the lists and can't be changed, and nothing is deleted: unarchiving brings back everything archived with it. A building with a draft, active or notice lease can't be archived."
        confirmLabel="Archive building"
        pendingLabel="Archiving…"
        onConfirm={async () => {
          const { cascade } = await archive.mutateAsync(building.id);
          setNotice(
            `Archived ${building.name}, with ${plural(cascade.floors, 'floor')} and ${plural(cascade.flats, 'flat')}.`,
          );
        }}
      />

      <ConfirmDialog
        open={dialog === 'unarchive'}
        onOpenChange={onOpenChange}
        title={`Unarchive ${building.name}?`}
        description="It comes back with the floors and flats that were archived with it. Any floor or flat archived on its own before stays archived."
        confirmLabel="Unarchive building"
        pendingLabel="Unarchiving…"
        onConfirm={async () => {
          const { cascade } = await unarchive.mutateAsync(building.id);
          setNotice(
            `Unarchived ${building.name}, with ${plural(cascade.floors, 'floor')} and ${plural(cascade.flats, 'flat')}.`,
          );
        }}
      />

      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={onOpenChange}
        title={`Delete ${building.name}?`}
        description="Deleting is for undoing a mistake, such as a building added twice. Its floors and flats are deleted with it, for good. If any of them has history, such as a lease, nothing is deleted."
        confirmLabel="Delete building"
        pendingLabel="Deleting…"
        destructive
        onConfirm={async () => {
          await remove.mutateAsync(building.id);
          const state: NoticeState = { notice: `Deleted ${building.name}.` };
          navigate('/buildings', { state });
        }}
        // DELETE_BLOCKED: it has history. The way out is archiving, one click away, unless
        // it already is archived.
        errorAction={(error) =>
          error instanceof ApiError && error.code === 'DELETE_BLOCKED' && !archived ? (
            <Button variant="outline" size="sm" className="mt-2" onClick={() => open('archive')}>
              Archive instead
            </Button>
          ) : null
        }
      />
    </section>
  );
}
