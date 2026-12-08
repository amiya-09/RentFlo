import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { deleteBuilding, deleteFlat, deleteFloor } from './deletion.service.js';

// DELETE /buildings|floors|flats/:id → 204 with no body. The actor and IP go into the
// audit rows (SPEC rule 8).

export async function deleteBuildingHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  await deleteBuilding(id, getAuth(req), clientIp(req));
  res.status(204).end();
}

export async function deleteFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  await deleteFloor(id, getAuth(req), clientIp(req));
  res.status(204).end();
}

export async function deleteFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Flat');
  await deleteFlat(id, getAuth(req), clientIp(req));
  res.status(204).end();
}
