import { z } from 'zod';
import { pageQuerySchema } from '../../lib/pagination.js';
import {
  nonNegativePaiseSchema,
  positivePaiseSchema,
  queryFlagSchema,
} from '../../lib/validation.js';

// Flat number: trimmed, then uppercased, so "a-101" and "A-101" are the same number (the
// unique index compares exact strings, as with lowercased emails). Letters and digits in
// groups joined by a single "-" or "/": 101, A-2, G1, B/12, PH-1. Spaces are rejected,
// not collapsed, so "A 2" can't sit beside "A-2" as a near-duplicate.
const flatNumber = z
  .string()
  .trim()
  .toUpperCase()
  .max(20)
  .regex(/^[A-Z0-9]+(?:[-/][A-Z0-9]+)*$/, 'Use letters and digits, joined by single - or /');

const bedrooms = z.number().int().min(0).max(20); // 0 = studio
const areaSqft = z.number().int().min(1).max(100_000);
const notes = z.string().trim().min(1).max(2000); // Owner-only

export const createFlatBodySchema = z.object({
  number: flatNumber,
  bedrooms: bedrooms.optional(),
  areaSqft: areaSqft.optional(),
  defaultRentPaise: positivePaiseSchema.optional(), // pre-fills a lease, so > 0 like Lease rent
  defaultDepositPaise: nonNegativePaiseSchema.optional(), // 0 = no deposit
  notes: notes.optional(),
});

export type CreateFlatBody = z.infer<typeof createFlatBodySchema>;

// Same PATCH rules as buildings and floors: absent = leave it, null = clear it, unknown
// keys are a 400. That includes floorId: a flat can't move floors (ARCHITECTURE §6).
export const updateFlatBodySchema = z
  .strictObject({
    number: flatNumber,
    bedrooms: bedrooms.nullable(),
    areaSqft: areaSqft.nullable(),
    defaultRentPaise: positivePaiseSchema.nullable(),
    defaultDepositPaise: nonNegativePaiseSchema.nullable(),
    notes: notes.nullable(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

export type UpdateFlatBody = z.infer<typeof updateFlatBodySchema>;

// GET /flats. Filters are ANDed conditions, not lookups: a buildingId and floorId that
// don't match, or an unknown id, simply match no flats (200, empty list). A malformed
// value is still a 400.
export const listFlatsQuerySchema = pageQuerySchema.extend({
  buildingId: z.uuid().optional(),
  floorId: z.uuid().optional(),
  occupancy: z.enum(['vacant', 'occupied']).optional(),
  archived: queryFlagSchema,
});

export type ListFlatsQuery = z.infer<typeof listFlatsQuerySchema>;
