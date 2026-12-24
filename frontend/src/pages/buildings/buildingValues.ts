import { z } from 'zod';
import type { Building, BuildingChanges, NewBuilding } from '@/api/property';

// The building form's values and what is sent from them. Apart from BuildingForm.tsx so that
// file exports only components (Vite's hot reload swaps a component file in place only then).

// The backend's rules (buildings.schemas.ts) in the app's words, checked before sending.
function requiredText(what: string, max: number) {
  return z.string().trim().min(1, `Enter the ${what}.`).max(max, `At most ${max} characters.`);
}

export const buildingSchema = z.object({
  name: requiredText('building name', 100),
  addressLine1: requiredText('address', 200),
  addressLine2: z.string().trim().max(200, 'At most 200 characters.'), // '' = none
  city: requiredText('city', 100),
  state: requiredText('state', 100),
  // Spaces dropped first, as the server does ("560 001" → "560001").
  pincode: z
    .string()
    .transform((value) => value.replace(/\s/g, ''))
    .pipe(z.string().regex(/^[1-9]\d{5}$/, 'Enter a 6-digit PIN code.')),
});

export type BuildingValues = z.infer<typeof buildingSchema>;
export type BuildingField = keyof BuildingValues;

export const BUILDING_FIELDS = [
  'name',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'pincode',
] as const satisfies readonly BuildingField[];

export const EMPTY_BUILDING: BuildingValues = {
  name: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  pincode: '',
};

export function buildingValuesOf(building: Building): BuildingValues {
  return {
    name: building.name,
    addressLine1: building.addressLine1,
    addressLine2: building.addressLine2 ?? '',
    city: building.city,
    state: building.state,
    pincode: building.pincode,
  };
}

// POST /buildings. A blank second line is left out: the API takes a line or nothing, never "".
export function newBuildingOf(values: BuildingValues): NewBuilding {
  const { addressLine2, ...rest } = values;
  return addressLine2 === '' ? rest : { ...rest, addressLine2 };
}

// PATCH /buildings/:id: the changed fields only. A cleared second line is sent as null, which
// is how PATCH says "remove it" (left out would mean "leave it as it is").
export function buildingChangesOf(
  values: BuildingValues,
  changed: readonly BuildingField[],
): BuildingChanges {
  const changes: BuildingChanges = {};
  for (const field of changed) {
    if (field === 'addressLine2') {
      changes.addressLine2 = values.addressLine2 === '' ? null : values.addressLine2;
    } else {
      // Narrowed: `field` is any field but addressLine2 here, each a string on both sides.
      changes[field] = values[field];
    }
  }
  return changes;
}
