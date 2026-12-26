import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  useArchiveFlat,
  useDeleteFlat,
  useFlat,
  useUnarchiveFlat,
  type FlatDetail,
} from '@/api/property';
import { ButtonLink } from '@/components/ButtonLink';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DetailList } from '@/components/DetailList';
import { DoneNotice } from '@/components/DoneNotice';
import { LeaseTable } from '@/components/LeaseTable';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatusBadge } from '@/components/StatusBadge';
import { WarningsNotice } from '@/components/WarningsNotice';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { formatPaise } from '@/lib/money';
import { noticeFrom, warningsFrom, type NoticeState } from '@/lib/routeNotice';
import { plural } from '@/lib/text';
import { floorName } from '@/pages/buildings/names';

// GET /flats/:id: the flat, who lives there now, and everyone who has.
export default function FlatPage() {
  const { id = '' } = useParams();
  const detail = useFlat(id);

  // First, even with an older copy cached (as BuildingPage).
  if (detail.error instanceof ApiError && detail.error.status === 404) {
    return <RecordNotFound what="flat" listPath="/flats" listName="Flats" />;
  }
  if (detail.data === undefined) {
    return detail.isError ? (
      <LoadError
        what="this flat"
        error={detail.error}
        onRetry={() => void detail.refetch()}
        retrying={detail.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the flat…</p>
    );
  }
  return <FlatView key={id} detail={detail.data} />;
}

type Dialog = 'archive' | 'unarchive' | 'delete' | null;

function FlatView({ detail }: { detail: FlatDetail }) {
  const { flat, floor, building, currentLease, leaseHistory } = detail;
  const archived = flat.archivedAt !== null;
  // A flat can't come back under an archived floor or building; the building first, since
  // its floors come back with it.
  const archivedParent =
    building.archivedAt !== null ? 'building' : floor.archivedAt !== null ? 'floor' : null;
  const navigate = useNavigate();
  const location = useLocation();
  const [notice, setNotice] = useState(() => noticeFrom(location.state));
  const [warnings, setWarnings] = useState(() => warningsFrom(location.state));
  const [dialog, setDialog] = useState<Dialog>(null);
  const archive = useArchiveFlat();
  const unarchive = useUnarchiveFlat();
  const remove = useDeleteFlat();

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
          <Link to={`/flats?buildingId=${building.id}&floorId=${floor.id}`} className="underline">
            {floorName(floor)}
          </Link>
          {' in '}
          <Link to={`/buildings/${building.id}`} className="underline">
            {building.name}
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">Flat {flat.number}</h1>
          {archived ? (
            <Badge variant="outline">Archived</Badge>
          ) : currentLease === null ? (
            <Badge variant="secondary">Vacant</Badge>
          ) : (
            <StatusBadge kind="lease" status={currentLease.status} />
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {archived ? (
          archivedParent === null && (
            <Button variant="outline" onClick={() => open('unarchive')}>
              Unarchive
            </Button>
          )
        ) : (
          <>
            <ButtonLink to={`/flats/${flat.id}/edit`} variant="outline">
              Edit
            </ButtonLink>
            <ButtonLink to={`/leases/new?flatId=${flat.id}`} variant="outline">
              New lease
            </ButtonLink>
            <Button variant="outline" onClick={() => open('archive')}>
              Archive
            </Button>
          </>
        )}
        <Button variant="ghost" className="text-destructive" onClick={() => open('delete')}>
          Delete
        </Button>
      </div>
      {archived && archivedParent !== null && (
        <p className="text-sm text-muted-foreground">
          Its {archivedParent} is archived.{' '}
          <Link to={`/buildings/${building.id}`} className="underline">
            Unarchive the {archivedParent}
          </Link>{' '}
          to bring this flat back.
        </p>
      )}

      <DoneNotice message={notice} />
      <WarningsNotice warnings={warnings} onDismiss={() => setWarnings([])} />

      <DetailList
        items={[
          [
            'Bedrooms',
            flat.bedrooms === null
              ? null
              : flat.bedrooms === 0
                ? 'Studio'
                : plural(flat.bedrooms, 'bedroom'),
          ],
          [
            'Area',
            flat.areaSqft === null ? null : `${flat.areaSqft.toLocaleString('en-IN')} sq ft`,
          ],
          [
            'Usual rent',
            flat.defaultRentPaise === null ? null : `${formatPaise(flat.defaultRentPaise)} a month`,
          ],
          [
            'Usual deposit',
            flat.defaultDepositPaise === null
              ? null
              : flat.defaultDepositPaise === 0
                ? 'No deposit'
                : formatPaise(flat.defaultDepositPaise),
          ],
          ['Notes', flat.notes],
        ]}
      />

      <section className="space-y-3" aria-labelledby="leases-heading">
        <h2 id="leases-heading" className="text-lg font-semibold">
          Leases
        </h2>
        {leaseHistory.length === 0 ? (
          <p className="text-muted-foreground">Nobody has rented this flat yet.</p>
        ) : (
          <LeaseTable leases={leaseHistory} show="tenants" />
        )}
      </section>

      <ConfirmDialog
        open={dialog === 'archive'}
        onOpenChange={onOpenChange}
        title={`Archive flat ${flat.number}?`}
        description="It leaves the lists and can't be changed or rented until it's unarchived. Its leases are kept. A flat with a draft, active or notice lease can't be archived."
        confirmLabel="Archive flat"
        pendingLabel="Archiving…"
        onConfirm={async () => {
          await archive.mutateAsync(flat.id);
          setNotice(`Archived flat ${flat.number}.`);
        }}
      />
      <ConfirmDialog
        open={dialog === 'unarchive'}
        onOpenChange={onOpenChange}
        title={`Unarchive flat ${flat.number}?`}
        description="It can be changed and rented again."
        confirmLabel="Unarchive flat"
        pendingLabel="Unarchiving…"
        onConfirm={async () => {
          await unarchive.mutateAsync(flat.id);
          setNotice(`Unarchived flat ${flat.number}.`);
        }}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={onOpenChange}
        title={`Delete flat ${flat.number}?`}
        description="Deleting is for undoing a mistake, such as a flat added twice. It's gone for good. A flat with history, such as a lease, isn't deleted."
        confirmLabel="Delete flat"
        pendingLabel="Deleting…"
        destructive
        onConfirm={async () => {
          await remove.mutateAsync(flat.id);
          const state: NoticeState = { notice: `Deleted flat ${flat.number}.` };
          navigate('/flats', { state });
        }}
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
