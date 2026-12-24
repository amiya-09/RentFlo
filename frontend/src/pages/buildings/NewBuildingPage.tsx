import { useNavigate } from 'react-router-dom';
import { useCreateBuilding } from '@/api/property';
import type { NoticeState } from '@/lib/routeNotice';
import { BuildingForm } from './BuildingForm';
import { EMPTY_BUILDING, newBuildingOf } from './buildingValues';

// POST /buildings, then the new building's page, where its floors are added.
export default function NewBuildingPage() {
  const navigate = useNavigate();
  const create = useCreateBuilding();

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Add a building</h1>
      <BuildingForm
        defaultValues={EMPTY_BUILDING}
        requireChange={false}
        submitLabel="Add building"
        pendingText="Adding…"
        cancelTo="/buildings"
        save={async (values) => {
          const building = await create.mutateAsync(newBuildingOf(values));
          const state: NoticeState = { notice: `Added ${building.name}. Now add its floors.` };
          navigate(`/buildings/${building.id}`, { state });
        }}
      />
    </section>
  );
}
