import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  archiveBuilding,
  archiveFlat,
  archiveFloor,
  unarchiveBuilding,
  unarchiveFlat,
  unarchiveFloor,
} from './archival.service.js';

// POST /buildings|floors|flats/:id/archive and /unarchive. No request body (anything sent
// is ignored). The actor and IP go into the audit rows (SPEC rule 8).

export async function archiveBuildingHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  res.status(200).json(await archiveBuilding(id, getAuth(req), clientIp(req)));
}

export async function unarchiveBuildingHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  res.status(200).json(await unarchiveBuilding(id, getAuth(req), clientIp(req)));
}

export async function archiveFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  res.status(200).json(await archiveFloor(id, getAuth(req), clientIp(req)));
}

export async function unarchiveFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Floor');
  res.status(200).json(await unarchiveFloor(id, getAuth(req), clientIp(req)));
}

export async function archiveFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Flat');
  res.status(200).json(await archiveFlat(id, getAuth(req), clientIp(req)));
}

export async function unarchiveFlatHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Flat');
  res.status(200).json(await unarchiveFlat(id, getAuth(req), clientIp(req)));
}
