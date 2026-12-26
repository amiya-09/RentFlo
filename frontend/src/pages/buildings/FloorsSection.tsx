import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useArchiveFloor,
  useDeleteFloor,
  useUnarchiveFloor,
  type Building,
  type Floor,
} from '@/api/property';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError } from '@/lib/api';
import { plural } from '@/lib/text';
import { FloorDialog } from './FloorDialog';
import { floorName } from './names';

type Dialog = 'add' | 'edit' | 'archive' | 'unarchive' | 'delete' | null;

// The floors of a building, from its detail (sorted by number, archived ones included), and
// what can be done with each. A floor's number links to its flats. A building that is archived shows its floors read-only: they
// were archived with it, and come back when it is unarchived.
export function FloorsSection({
  building,
  floors,
  onNotice,
}: {
  building: Building;
  floors: Floor[];
  onNotice: (message: string | null) => void;
}) {
  const editable = building.archivedAt === null;
  const archivedCount = floors.filter((floor) => floor.archivedAt !== null).length;
  const [showArchived, setShowArchived] = useState(false);
  const shown =
    showArchived || !editable ? floors : floors.filter((floor) => floor.archivedAt === null);

  const [dialog, setDialog] = useState<Dialog>(null);
  // The floor the open dialog is about. Kept after it closes, so a dialog's title doesn't
  // change while it fades out.
  const [target, setTarget] = useState<Floor | null>(null);
  const archive = useArchiveFloor();
  const unarchive = useUnarchiveFloor();
  const remove = useDeleteFloor();

  function open(next: Dialog, floor: Floor | null = null) {
    onNotice(null);
    setTarget(floor);
    setDialog(next);
  }
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) {
      setDialog(null);
    }
  };
  // One above the highest floor, archived ones too (their numbers stay taken); 0 for the
  // first. Never above 200, the API's limit.
  const suggestedNumber =
    floors.length === 0 ? 0 : Math.min(200, Math.max(...floors.map((floor) => floor.number)) + 1);

  return (
    <section className="space-y-3" aria-labelledby="floors-heading">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="floors-heading" className="text-lg font-semibold">
          Floors
        </h2>
        {editable && (
          <Button size="sm" onClick={() => open('add')}>
            Add floor
          </Button>
        )}
        {editable && archivedCount > 0 && (
          <label className="ml-auto flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
            />
            Show archived floors ({archivedCount})
          </label>
        )}
      </div>

      {!editable && (
        <p className="text-sm text-muted-foreground">
          This building is archived. Unarchive it to change its floors.
        </p>
      )}

      {shown.length === 0 ? (
        <p className="text-muted-foreground">
          {floors.length === 0
            ? 'No floors yet. Start with the ground floor, number 0.'
            : 'Every floor is archived.'}
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Number</TableHead>
              <TableHead>Name</TableHead>
              {editable && <TableHead className="text-right">Actions</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((floor) => {
              const name = floorName(floor);
              return (
                <TableRow key={floor.id}>
                  <TableCell>
                    <Link
                      to={`/flats?buildingId=${building.id}&floorId=${floor.id}${
                        floor.archivedAt === null ? '' : '&archived=true'
                      }`}
                      aria-label={`Flats on ${name}`}
                      className="font-medium underline"
                    >
                      {floor.number}
                    </Link>
                  </TableCell>
                  <TableCell>
                    {floor.label ?? '—'}
                    {floor.archivedAt !== null && (
                      <Badge variant="outline" className="ml-2">
                        Archived
                      </Badge>
                    )}
                  </TableCell>
                  {editable && (
                    <TableCell className="space-x-1 text-right">
                      {floor.archivedAt === null ? (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Edit ${name}`}
                            onClick={() => open('edit', floor)}
                          >
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Archive ${name}`}
                            onClick={() => open('archive', floor)}
                          >
                            Archive
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={`Unarchive ${name}`}
                          onClick={() => open('unarchive', floor)}
                        >
                          Unarchive
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        aria-label={`Delete ${name}`}
                        onClick={() => open('delete', floor)}
                      >
                        Delete
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {(dialog === 'add' || dialog === 'edit') && (
        <FloorDialog
          buildingId={building.id}
          floor={dialog === 'edit' ? target : null}
          suggestedNumber={suggestedNumber}
          onClose={() => setDialog(null)}
        />
      )}

      {target !== null && (
        <>
          <ConfirmDialog
            open={dialog === 'archive'}
            onOpenChange={onOpenChange}
            title={`Archive ${floorName(target)}?`}
            description="Its flats are archived with it. Nothing is deleted: unarchiving brings back the flats archived with it. A floor with a draft, active or notice lease can't be archived."
            confirmLabel="Archive floor"
            pendingLabel="Archiving…"
            onConfirm={async () => {
              const { cascade } = await archive.mutateAsync(target.id);
              onNotice(`Archived ${floorName(target)}, with ${plural(cascade.flats, 'flat')}.`);
            }}
          />
          <ConfirmDialog
            open={dialog === 'unarchive'}
            onOpenChange={onOpenChange}
            title={`Unarchive ${floorName(target)}?`}
            description="It comes back with the flats that were archived with it. A flat archived on its own before stays archived."
            confirmLabel="Unarchive floor"
            pendingLabel="Unarchiving…"
            onConfirm={async () => {
              const { cascade } = await unarchive.mutateAsync(target.id);
              onNotice(`Unarchived ${floorName(target)}, with ${plural(cascade.flats, 'flat')}.`);
            }}
          />
          <ConfirmDialog
            open={dialog === 'delete'}
            onOpenChange={onOpenChange}
            title={`Delete ${floorName(target)}?`}
            description="Deleting is for undoing a mistake, such as a floor added twice. Its flats are deleted with it, for good. If any of them has history, such as a lease, nothing is deleted."
            confirmLabel="Delete floor"
            pendingLabel="Deleting…"
            destructive
            onConfirm={async () => {
              await remove.mutateAsync(target.id);
              onNotice(`Deleted ${floorName(target)}.`);
            }}
            errorAction={(error) =>
              error instanceof ApiError &&
              error.code === 'DELETE_BLOCKED' &&
              target.archivedAt === null ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => open('archive', target)}
                >
                  Archive instead
                </Button>
              ) : null
            }
          />
        </>
      )}
    </section>
  );
}
