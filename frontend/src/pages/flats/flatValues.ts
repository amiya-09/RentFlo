import { z } from 'zod';
import type { Flat, NewFlat } from '@/api/property';
import {
  optionalRupeesSchema,
  optionalTextSchema,
  optionalWholeNumberSchema,
  withoutNulls,
} from '@/lib/forms';
import { paiseToRupeesInput } from '@/lib/money';

// The backend's rules (flats.schemas.ts) in the app's words. Every input holds text; the
// schema turns it into what the API takes, with null for a blank optional field.
export const flatSchema = z.object({
  number: z
    .string()
    .trim()
    .toUpperCase() // as the server does: "a-101" and "A-101" are the same flat
    .min(1, { error: 'Enter the flat number.', abort: true })
    .max(20, 'At most 20 characters.')
    .regex(
      /^[A-Z0-9]+(?:[-/][A-Z0-9]+)*$/,
      'Use letters and digits, joined by a single - or /, such as 101, A-2 or B/12.',
    ),
  bedrooms: optionalWholeNumberSchema(0, 20),
  areaSqft: optionalWholeNumberSchema(1, 100_000),
  defaultRentPaise: optionalRupeesSchema(),
  defaultDepositPaise: optionalRupeesSchema({ allowZero: true }), // ₹0 = no deposit
  notes: optionalTextSchema(2000),
});

export type FlatInputs = z.input<typeof flatSchema>; // what the inputs hold: text
export type FlatValues = z.output<typeof flatSchema>; // what the schema makes of it

export const FLAT_FIELDS = [
  'number',
  'bedrooms',
  'areaSqft',
  'defaultRentPaise',
  'defaultDepositPaise',
  'notes',
] as const satisfies readonly (keyof FlatValues)[];

export const EMPTY_FLAT: FlatInputs = {
  number: '',
  bedrooms: '',
  areaSqft: '',
  defaultRentPaise: '',
  defaultDepositPaise: '',
  notes: '',
};

export function flatInputsOf(flat: Flat): FlatInputs {
  const money = (paise: number | null) => (paise === null ? '' : paiseToRupeesInput(paise));
  return {
    number: flat.number,
    bedrooms: flat.bedrooms?.toString() ?? '',
    areaSqft: flat.areaSqft?.toString() ?? '',
    defaultRentPaise: money(flat.defaultRentPaise),
    defaultDepositPaise: money(flat.defaultDepositPaise),
    notes: flat.notes ?? '',
  };
}

export function newFlatOf({ number, ...optional }: FlatValues): NewFlat {
  return { number, ...withoutNulls(optional) };
}
