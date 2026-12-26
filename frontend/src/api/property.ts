import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { fetchAllPages, usePagedList, type Warning } from './common';
import type { Lease, LeaseMember } from './leases';
import type { LeaseStatus } from './statuses';

// Buildings, floors and flats (ARCHITECTURE §5 "Buildings, floors, flats").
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

export interface Flat {
  id: string;
  floorId: string;
  number: string; // "101", "A-2": letters and digits, upper case
  bedrooms: number | null; // 0 = studio
  areaSqft: number | null;
  defaultRentPaise: number | null; // pre-fills a new lease
  defaultDepositPaise: number | null; // 0 = no deposit
  notes: string | null; // the Owner's own
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  occupied: boolean; // it has an ACTIVE or NOTICE lease
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
}

// A row of GET /flats: the flat, and who lives there now (drafts don't count).
export interface FlatListItem extends Flat {
  currentLease: {
    id: string;
    status: LeaseStatus;
    moveOutDate: string | null;
    tenants: LeaseMember[];
  } | null;
}

// GET /flats/:id. Here `floor` and `building` also say whether they are archived, which is
// what stops the flat being unarchived.
export interface FlatDetail {
  flat: Flat;
  floor: Flat['floor'] & { archivedAt: string | null };
  building: Flat['building'] & { archivedAt: string | null };
  occupied: boolean;
  currentLease: Lease | null;
  leaseHistory: Lease[]; // every lease, newest first; the current one and drafts included
}

// The fields the Owner types.
type FlatFields = Pick<
  Flat,
  'number' | 'bedrooms' | 'areaSqft' | 'defaultRentPaise' | 'defaultDepositPaise' | 'notes'
>;

// POST /floors/:id/flats: only the number is required, and nothing may be null.
// `{ [K in keyof T]?: NonNullable<T[K]> }` is a mapped type: for every key of T, the same
// key, optional (`?`), with null taken out of its type.
export type NewFlat = { number: string } & {
  [K in keyof FlatFields]?: NonNullable<FlatFields[K]>;
};

// PATCH /flats/:id: null clears a field (the number can't be).
export type FlatChanges = Partial<FlatFields>;

// Creating or changing a flat answers with advice too, such as "Flat 101 also exists on
// floor 2 of this building."
export interface SavedFlat {
  flat: Flat;
  warnings: Warning[];
}

export const OCCUPANCIES = ['vacant', 'occupied'] as const;
export type Occupancy = (typeof OCCUPANCIES)[number];

export interface FlatFilters {
  buildingId?: string;
  floorId?: string;
  occupancy?: Occupancy;
  archived?: true; // archived ones too
}

// Every cached read about buildings, floors and flats sits under this key, so one invalidation
// reaches all of them.
export const PROPERTY_KEY = ['property'] as const;
const BUILDINGS_KEY = [...PROPERTY_KEY, 'buildings'] as const;
export const buildingKey = (id: string | null) => [...PROPERTY_KEY, 'building', id] as const;
const FLATS_KEY = [...PROPERTY_KEY, 'flats'] as const;
const flatKey = (id: string) => [...PROPERTY_KEY, 'flat', id] as const;

// The buildings list, page by page. `archived: true` lists archived ones too (the API's
// ?archived=true); left out, only live ones.
export function useBuildings(includeArchived: boolean) {
  return usePagedList<Building>(BUILDINGS_KEY, '/buildings', {
    archived: includeArchived ? true : undefined,
  });
}

// One building with every floor, archived ones included: the page filters them itself, so
// "Show archived floors" needs no second request and can say how many there are. null: no
// building chosen yet (a <select> still on its first option), so nothing is asked.
export function useBuilding(id: string | null) {
  return useQuery({
    queryKey: buildingKey(id),
    enabled: id !== null,
    queryFn: ({ signal }) =>
      apiFetch<BuildingDetail>(`/buildings/${id}`, { query: { archived: true }, signal }),
  });
}

// Every building, archived ones too, for a <select>.
export function useAllBuildings() {
  return useQuery({
    queryKey: [...BUILDINGS_KEY, 'all'],
    queryFn: ({ signal }) => fetchAllPages<Building>('/buildings', { archived: true }, signal),
  });
}

// GET /flats, page by page. Filters left out don't filter.
export function useFlats(filters: FlatFilters) {
  return usePagedList<FlatListItem>(FLATS_KEY, '/flats', { ...filters });
}

export function useFlat(id: string) {
  return useQuery({
    queryKey: flatKey(id),
    queryFn: ({ signal }) => apiFetch<FlatDetail>(`/flats/${id}`, { signal }),
  });
}

// A write about buildings, floors or flats. One rule for the area: afterwards, every cached read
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

export function useCreateFlat() {
  return usePropertyWrite(({ floorId, body }: { floorId: string; body: NewFlat }) =>
    apiFetch<SavedFlat>(`/floors/${floorId}/flats`, { method: 'POST', body }),
  );
}

export function useUpdateFlat(id: string) {
  return usePropertyWrite((changes: FlatChanges) =>
    apiFetch<SavedFlat>(`/flats/${id}`, { method: 'PATCH', body: changes }),
  );
}

export function useArchiveFlat() {
  return usePropertyWrite((id: string) =>
    apiFetch<{ flat: Flat }>(`/flats/${id}/archive`, { method: 'POST' }),
  );
}

export function useUnarchiveFlat() {
  return usePropertyWrite((id: string) =>
    apiFetch<{ flat: Flat }>(`/flats/${id}/unarchive`, { method: 'POST' }),
  );
}

// Only the lists, for the same reason as useDeleteBuilding.
export function useDeleteFlat() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/flats/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: FLATS_KEY }),
  });
}
