import { z } from 'zod';

// 0 = ground, -1 = basement. -5..200 fits any real building and catches typos like 2000.
const floorNumber = z.number().int().min(-5).max(200);
const label = z.string().trim().min(1).max(50); // "Ground", "Terrace"

export const createFloorBodySchema = z.object({
  number: floorNumber,
  label: label.optional(),
});

export type CreateFloorBody = z.infer<typeof createFloorBodySchema>;

// Same PATCH rules as buildings: absent = leave alone, label null = clear it, unknown keys
// (including buildingId: a floor can't move to another building) are a 400.
export const updateFloorBodySchema = z
  .strictObject({ number: floorNumber, label: label.nullable() })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

export type UpdateFloorBody = z.infer<typeof updateFloorBodySchema>;
