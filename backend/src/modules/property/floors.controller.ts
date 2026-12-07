import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { createFlatBodySchema } from './flats.schemas.js';
import { createFlat } from './flats.service.js';
import { updateFloorBodySchema } from './floors.schemas.js';
import { updateFloor } from './floors.service.js';

export async function updateFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  const body = updateFloorBodySchema.parse(req.body);
  res.status(200).json({ floor: await updateFloor(id, body) });
}

// { flat, warnings }: warnings is always present (empty when there's nothing to say).
export async function createFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  const body = createFlatBodySchema.parse(req.body);
  res.status(201).json(await createFlat(id, body));
}
