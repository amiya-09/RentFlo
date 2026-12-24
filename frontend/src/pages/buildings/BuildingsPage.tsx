import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useBuildings } from '@/api/property';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { noticeFrom } from '@/lib/routeNotice';
import { addressOf } from './names';

// GET /buildings, oldest first, page by page. "Show archived" is in the address
// (?archived=true), so a reload or a link keeps it, and Back undoes it.
export default function BuildingsPage() {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const showArchived = searchParams.get('archived') === 'true';
  const list = useBuildings(showArchived);
  const buildings = allItems(list.data);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">Buildings</h1>
        <Link to="/buildings/new" className={buttonVariants({ size: 'sm' })}>
          Add building
        </Link>
        <label className="ml-auto flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setSearchParams(e.target.checked ? { archived: 'true' } : {})}
          />
          Show archived
        </label>
      </div>

      <DoneNotice message={noticeFrom(location.state)} />

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the buildings"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading buildings…</p>
        )
      ) : buildings.length === 0 ? (
        <p className="text-muted-foreground">
          {showArchived
            ? 'No buildings yet. Add your first one.'
            : 'No buildings to show. Add one, or tick Show archived to see archived ones.'}
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Address</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {buildings.map((building) => (
              <TableRow key={building.id}>
                <TableCell>
                  <Link to={`/buildings/${building.id}`} className="font-medium underline">
                    {building.name}
                  </Link>
                  {building.archivedAt !== null && (
                    <Badge variant="outline" className="ml-2">
                      Archived
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="whitespace-normal">{addressOf(building)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <LoadMore {...list} />
    </section>
  );
}
