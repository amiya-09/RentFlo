import { useAllBuildings, useBuilding, type Building, type Floor } from '@/api/property';
import { LoadError } from '@/components/LoadError';
import { Field, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { floorName } from '@/pages/buildings/names';

export interface Place {
  buildingId: string | null;
  floorId: string | null;
}

// A building, then one of its floors: the flats list's filter, and where a new flat goes.
// `liveOnly` leaves archived ones out (nothing can be added to them). `emptyLabel` is each
// select's first option: "Any building", "Choose a building".
export function BuildingFloorPicker({
  place,
  onChange,
  liveOnly = false,
  emptyLabel,
}: {
  place: Place;
  onChange: (place: Place) => void;
  liveOnly?: boolean;
  emptyLabel: { building: string; floor: string };
}) {
  const buildings = useAllBuildings();
  const detail = useBuilding(place.buildingId);
  const failed = buildings.isError ? buildings : detail.isError ? detail : null;
  const offered = <T extends Building | Floor>(rows: T[] | undefined): T[] =>
    (rows ?? []).filter((row) => !liveOnly || row.archivedAt === null);

  return (
    <>
      <Field className="w-auto">
        <FieldLabel htmlFor="place-building">Building</FieldLabel>
        <NativeSelect
          id="place-building"
          value={place.buildingId ?? ''}
          // Another building has other floors, so the floor is chosen again.
          onChange={(e) =>
            onChange({ buildingId: e.target.value === '' ? null : e.target.value, floorId: null })
          }
        >
          <NativeSelectOption value="">{emptyLabel.building}</NativeSelectOption>
          {offered(buildings.data).map((building) => (
            <NativeSelectOption key={building.id} value={building.id}>
              {building.name}
              {building.archivedAt === null ? '' : ' (archived)'}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field className="w-auto">
        <FieldLabel htmlFor="place-floor">Floor</FieldLabel>
        <NativeSelect
          id="place-floor"
          disabled={place.buildingId === null}
          value={place.floorId ?? ''}
          onChange={(e) =>
            onChange({ ...place, floorId: e.target.value === '' ? null : e.target.value })
          }
        >
          <NativeSelectOption value="">{emptyLabel.floor}</NativeSelectOption>
          {offered(detail.data?.floors).map((floor) => (
            <NativeSelectOption key={floor.id} value={floor.id}>
              {floorName(floor)}
              {floor.archivedAt === null ? '' : ' (archived)'}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      {failed !== null && (
        <LoadError
          what="the buildings and floors"
          error={failed.error}
          onRetry={() => void failed.refetch()}
          retrying={failed.isFetching}
        />
      )}
    </>
  );
}
