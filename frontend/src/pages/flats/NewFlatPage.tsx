import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCreateFlat } from '@/api/property';
import { BuildingFloorPicker, type Place } from '@/components/BuildingFloorPicker';
import type { NoticeState } from '@/lib/routeNotice';
import { FlatForm } from './FlatForm';
import { EMPTY_FLAT, newFlatOf } from './flatValues';

// POST /floors/:id/flats, then the new flat's page with any advice the server gave. The
// building and floor are in the address (?buildingId&floorId), so a floor's "Add flat" link
// arrives with both chosen.
export default function NewFlatPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const place: Place = { buildingId: params.get('buildingId'), floorId: params.get('floorId') };
  const create = useCreateFlat();

  function choose({ buildingId, floorId }: Place) {
    setParams(
      {
        ...(buildingId === null ? {} : { buildingId }),
        ...(floorId === null ? {} : { floorId }),
      },
      { replace: true }, // choosing a floor isn't a step to go Back through
    );
  }

  const { floorId } = place;
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Add a flat</h1>
      <div className="flex flex-wrap items-end gap-4">
        <BuildingFloorPicker
          place={place}
          onChange={choose}
          liveOnly
          emptyLabel={{ building: 'Choose a building', floor: 'Choose a floor' }}
        />
      </div>
      {floorId === null ? (
        <p className="text-muted-foreground">Choose the building and floor the flat is on.</p>
      ) : (
        <FlatForm
          defaultValues={EMPTY_FLAT}
          submitLabel="Add flat"
          pendingText="Adding…"
          cancelTo={`/flats?${params.toString()}`}
          save={async (values) => {
            const { flat, warnings } = await create.mutateAsync({
              floorId,
              body: newFlatOf(values),
            });
            const state: NoticeState = { notice: `Added flat ${flat.number}.`, warnings };
            navigate(`/flats/${flat.id}`, { state });
          }}
        />
      )}
    </section>
  );
}
