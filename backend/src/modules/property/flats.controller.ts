import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { listFlatsQuerySchema, updateFlatBodySchema } from './flats.schemas.js';
import { getFlat, listFlats, updateFlat } from './flats.service.js';

// ZodErrors from .parse() become 400 "Validation failed" in errorHandler.
// Flats are created through their floor: POST /floors/:id/flats (floors.controller.ts).

export async function listFlatsHandler(req: Request, res: Response): Promise<void> {
  const query = listFlatsQuerySchema.parse(req.query);
  res.status(200).json(await listFlats(query));
}

export async function getFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Flat');
  res.status(200).json(await getFlat(id));
}

// { flat, warnings }: warnings is always present (empty when there's nothing to say).
export async function updateFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Flat');
  const body = updateFlatBodySchema.parse(req.body);
  res.status(200).json(await updateFlat(id, body));
}
