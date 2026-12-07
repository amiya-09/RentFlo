import { z } from 'zod';
import { pageQuerySchema } from '../../lib/pagination.js';
import { queryFlagSchema } from '../../lib/validation.js';

// Indian PIN code: 6 digits, the first 1–9. Spaces are dropped first ("560 001" → "560001").
// Stored as a string: it's an identifier, not a number we do maths on (a leading digit
// rule, not a range, decides validity).
const pincodeSchema = z
  .string()
  .transform((value) => value.replace(/\s/g, ''))
  .pipe(z.string().regex(/^[1-9]\d{5}$/, 'Enter a 6-digit PIN code'));

const name = z.string().trim().min(1).max(100);
const addressLine = z.string().trim().min(1).max(200);
const place = z.string().trim().min(1).max(100); // city, state (state is free text)

export const createBuildingBodySchema = z.object({
  name,
  addressLine1: addressLine,
  addressLine2: addressLine.optional(),
  city: place,
  state: place,
  pincode: pincodeSchema,
});

export type CreateBuildingBody = z.infer<typeof createBuildingBodySchema>;

// PATCH: every field optional (absent = leave it alone), and addressLine2 may be null
// (= clear it). Strict: an unknown key such as "pinCode" or "archivedAt" is a 400 rather
// than silently ignored, so a typo can't look like a successful save.
export const updateBuildingBodySchema = z
  .strictObject({
    name,
    addressLine1: addressLine,
    addressLine2: addressLine.nullable(),
    city: place,
    state: place,
    pincode: pincodeSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

// .partial() made every key optional, so the inferred type is
// { name?: string; addressLine2?: string | null; ... }: `?` = may be absent (leave it),
// `| null` = clear it.
export type UpdateBuildingBody = z.infer<typeof updateBuildingBodySchema>;

// GET /buildings: pagination plus ?archived=true to include archived buildings.
export const listBuildingsQuerySchema = pageQuerySchema.extend({ archived: queryFlagSchema });

// GET /buildings/:id and /buildings/:id/floors: ?archived=true to include archived floors.
export const archivedQuerySchema = z.object({ archived: queryFlagSchema });
