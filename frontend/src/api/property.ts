import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { usePagedList } from './common';

// Buildings and floors (ARCHITECTURE §5 "Buildings, floors, flats"); flats join in piece 42.
// Owner only. Timestamps arrive as ISO strings.

export interface Building {
  id: string;
  name: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  pincode: string; // 6 digits, kept as text: an identifier, not a number
  archivedAt: string | null; // set: archived (read-only until unarchived)
  createdAt: string;
  updatedAt: string;
}

export interface Floor {
  id: string;
  buildingId: string;
  number: number; // 0 ground, -1 basement; -5 to 200
  label: string | null; // "Ground", "Terrace"
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// GET /buildings/:id: the building and its floors, sorted by number.
export interface BuildingDetail {
  building: Building;
  floors: Floor[];
}

// The fields the Owner types. `Pick<Building, 'name' | …>` is Building with only those keys,
// so a type change on Building reaches these too.
type BuildingFields = Pick<
  Building,
  'name' | 'addressLine1' | 'addressLine2' | 'city' | 'state' | 'pincode'
>;

// POST /buildings. `A & B` (an intersection) has the keys of both: every field except
// addressLine2, plus an addressLine2 that may be left out but is never null.
export type NewBuilding = Omit<BuildingFields, 'addressLine2'> & { addressLine2?: string };

// PATCH /buildings/:id: any of them; addressLine2 null clears it.
export type BuildingChanges = Partial<BuildingFields>;

export interface NewFloor {
  number: number;
  label?: string;
}

// PATCH /floors/:id: label null clears it.
export type FloorChanges = Partial<Pick<Floor, 'number' | 'label'>>;

// What archive and unarchive answer: the row as it is now, and how many rows underneath
// the cascade changed with it (ARCHITECTURE §5 Archival).
export interface BuildingArchival {
  building: Building;
  cascade: { floors: number; flats: number };
}

export interface FloorArchival {
  floor: Floor;
  cascade: { flats: number };
}

// Every cached read about buildings and floors sits under this key, so one invalidation
// reaches all of them.
export const PROPERTY_KEY = ['property'] as const;
const BUILDINGS_KEY = [...PROPERTY_KEY, 'buildings'] as const;
export const buildingKey = (id: string) => [...PROPERTY_KEY, 'building', id] as const;

// The buildings list, page by page. `archived: true` lists archived ones too (the API's
// ?archived=true); left out, only live ones.
export function useBuildings(includeArchived: boolean) {
  return usePagedList<Building>(BUILDINGS_KEY, '/buildings', {
    archived: includeArchived ? true : undefined,
  });
}

// One building with every floor, archived ones included: the page filters them itself, so
// "Show archived floors" needs no second request and can say how many there are.
export function useBuilding(id: string) {
  return useQuery({
    queryKey: buildingKey(id),
    queryFn: ({ signal }) =>
      apiFetch<BuildingDetail>(`/buildings/${id}`, { query: { archived: true }, signal }),
  });
}

// A write about buildings or floors. One rule for the area: afterwards, every cached read
// under PROPERTY_KEY is out of date, since an archive changes the building, its floors and
// its list row at once. What is on screen is fetched again; the rest when next shown.
//
// onSettled, not onSuccess: after a refusal too. A 409 such as "already archived" means
// this screen was out of date (another tab), and fetching shows how things are. The promise
// is returned, so mutateAsync resolves once the screen has the fresh data.
function usePropertyWrite<TInput, TResult>(write: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSettled: () => queryClient.invalidateQueries({ queryKey: PROPERTY_KEY }),
  });
}

export function useCreateBuilding() {
  return usePropertyWrite(
    async (body: NewBuilding) =>
      (await apiFetch<{ building: Building }>('/buildings', { method: 'POST', body })).building,
  );
}

export function useUpdateBuilding(id: string) {
  return usePropertyWrite(
    async (changes: BuildingChanges) =>
      (
        await apiFetch<{ building: Building }>(`/buildings/${id}`, {
          method: 'PATCH',
          body: changes,
        })
      ).building,
  );
}

export function useArchiveBuilding() {
  return usePropertyWrite((id: string) =>
    apiFetch<BuildingArchival>(`/buildings/${id}/archive`, { method: 'POST' }),
  );
}

export function useUnarchiveBuilding() {
  return usePropertyWrite((id: string) =>
    apiFetch<BuildingArchival>(`/buildings/${id}/unarchive`, { method: 'POST' }),
  );
}

// Not usePropertyWrite: the page showing this building would fetch it again and get a 404
// while it is still on screen. Only the lists are marked out of date; the page then leaves.
export function useDeleteBuilding() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/buildings/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BUILDINGS_KEY }),
  });
}

export function useCreateFloor(buildingId: string) {
  return usePropertyWrite(
    async (body: NewFloor) =>
      (
        await apiFetch<{ floor: Floor }>(`/buildings/${buildingId}/floors`, {
          method: 'POST',
          body,
        })
      ).floor,
  );
}

export function useUpdateFloor() {
  return usePropertyWrite(
    async ({ id, changes }: { id: string; changes: FloorChanges }) =>
      (await apiFetch<{ floor: Floor }>(`/floors/${id}`, { method: 'PATCH', body: changes })).floor,
  );
}

export function useArchiveFloor() {
  return usePropertyWrite((id: string) =>
    apiFetch<FloorArchival>(`/floors/${id}/archive`, { method: 'POST' }),
  );
}

export function useUnarchiveFloor() {
  return usePropertyWrite((id: string) =>
    apiFetch<FloorArchival>(`/floors/${id}/unarchive`, { method: 'POST' }),
  );
}

export function useDeleteFloor() {
  return usePropertyWrite((id: string) => apiFetch<void>(`/floors/${id}`, { method: 'DELETE' }));
}
