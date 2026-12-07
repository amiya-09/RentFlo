import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { updateFloorBodySchema } from './floors.schemas.js';
import { updateFloor } from './floors.service.js';

export async function updateFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  const body = updateFloorBodySchema.parse(req.body);
  res.status(200).json({ floor: await updateFloor(id, body) });
}
