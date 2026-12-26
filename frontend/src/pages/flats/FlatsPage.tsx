import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { OCCUPANCIES, useFlats, type FlatListItem } from '@/api/property';
import { BuildingFloorPicker } from '@/components/BuildingFloorPicker';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Field, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { noticeFrom } from '@/lib/routeNotice';
import { floorName } from '@/pages/buildings/names';

// GET /flats, page by page. Every filter is in the address, so a floor's "Flats" link is
// just this page with two filters set, and a reload or Back keeps them.
export default function FlatsPage() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const buildingId = params.get('buildingId');
  const floorId = params.get('floorId');
  // Anything else in the address isn't an occupancy, and is ignored rather than sent.
  const occupancy = OCCUPANCIES.find((value) => value === params.get('occupancy'));
  const archived = params.get('archived') === 'true';

  const list = useFlats({
    buildingId: buildingId ?? undefined,
    floorId: floorId ?? undefined,
    occupancy,
    archived: archived ? true : undefined,
  });
  const flats = allItems(list.data);
  const emptyText =
    buildingId !== null || occupancy !== undefined
      ? 'No flats match these filters.'
      : archived
        ? 'No flats yet. Add your first one.'
        : 'No flats to show. Add one, or tick Show archived to see archived ones.';

  // Changes some filters and keeps the others; null takes one out of the address.
  function setFilters(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) {
        next.delete(name);
      } else {
        next.set(name, value);
      }
    }
    setParams(next);
  }

  // The new flat starts from the building and floor being looked at.
  const place = new URLSearchParams();
  if (buildingId !== null) {
    place.set('buildingId', buildingId);
  }
  if (floorId !== null) {
    place.set('floorId', floorId);
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">Flats</h1>
        <Link
          to={{ pathname: '/flats/new', search: place.toString() }}
          className={buttonVariants({ size: 'sm' })}
        >
          Add flat
        </Link>
      </div>

      <DoneNotice message={noticeFrom(location.state)} />

      <div className="flex flex-wrap items-end gap-4">
        <BuildingFloorPicker
          place={{ buildingId, floorId }}
          onChange={(next) => setFilters({ buildingId: next.buildingId, floorId: next.floorId })}
          emptyLabel={{ building: 'Any building', floor: 'Any floor' }}
        />
        <Field className="w-auto">
          <FieldLabel htmlFor="occupancy">Occupancy</FieldLabel>
          <NativeSelect
            id="occupancy"
            value={occupancy ?? ''}
            onChange={(e) => setFilters({ occupancy: e.target.value || null })}
          >
            <NativeSelectOption value="">Any</NativeSelectOption>
            <NativeSelectOption value="vacant">Vacant</NativeSelectOption>
            <NativeSelectOption value="occupied">Occupied</NativeSelectOption>
          </NativeSelect>
        </Field>
        <label className="flex items-center gap-2 pb-1.5 text-sm">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => setFilters({ archived: e.target.checked ? 'true' : null })}
          />
          Show archived
        </label>
      </div>

      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the flats"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading flats…</p>
        )
      ) : flats.length === 0 ? (
        <p className="text-muted-foreground">{emptyText}</p>
      ) : (
        <FlatTable flats={flats} />
      )}

      <LoadMore {...list} />
    </section>
  );
}

function FlatTable({ flats }: { flats: FlatListItem[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Flat</TableHead>
          <TableHead>Building</TableHead>
          <TableHead>Who lives there</TableHead>
          <TableHead className="text-right">Usual rent</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {flats.map((flat) => (
          <TableRow key={flat.id}>
            <TableCell>
              <Link to={`/flats/${flat.id}`} className="font-medium underline">
                {flat.number}
              </Link>
              {flat.archivedAt !== null && (
                <Badge variant="outline" className="ml-2">
                  Archived
                </Badge>
              )}
            </TableCell>
            <TableCell>
              {flat.building.name}, {floorName(flat.floor)}
            </TableCell>
            <TableCell className="whitespace-normal">
              {flat.currentLease === null ? (
                <span className="text-muted-foreground">Vacant</span>
              ) : (
                <>
                  {flat.currentLease.tenants.map((tenant) => tenant.name).join(', ')}{' '}
                  <StatusBadge kind="lease" status={flat.currentLease.status} />
                  {flat.currentLease.moveOutDate !== null && (
                    <span className="block text-xs text-muted-foreground">
                      Last day {formatDate(flat.currentLease.moveOutDate)}
                    </span>
                  )}
                </>
              )}
            </TableCell>
            <TableCell className="text-right">
              {flat.defaultRentPaise === null ? '—' : formatPaise(flat.defaultRentPaise)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
