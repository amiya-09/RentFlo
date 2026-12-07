import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import {
  archivedQuerySchema,
  createBuildingBodySchema,
  listBuildingsQuerySchema,
  updateBuildingBodySchema,
} from './buildings.schemas.js';
import { createBuilding, getBuilding, listBuildings, updateBuilding } from './buildings.service.js';
import { createFloorBodySchema } from './floors.schemas.js';
import { createFloor, listFloorsOfBuilding } from './floors.service.js';

// ZodErrors from .parse() become 400 "Validation failed" in errorHandler.

export async function listBuildingsHandler(req: Request, res: Response): Promise<void> {
  const query = listBuildingsQuerySchema.parse(req.query);
  res.status(200).json(await listBuildings(query));
}

export async function createBuildingHandler(req: Request, res: Response): Promise<void> {
  const body = createBuildingBodySchema.parse(req.body);
  res.status(201).json({ building: await createBuilding(body) });
}

export async function getBuildingHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  const { archived } = archivedQuerySchema.parse(req.query);
  res.status(200).json(await getBuilding(id, archived));
}

export async function updateBuildingHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  const body = updateBuildingBodySchema.parse(req.body);
  res.status(200).json({ building: await updateBuilding(id, body) });
}

// Not paginated: every floor, sorted by number (see listFloors).
export async function listFloorsHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  const { archived } = archivedQuerySchema.parse(req.query);
  res.status(200).json({ items: await listFloorsOfBuilding(id, archived) });
}

export async function createFloorHandler(req: Request, res: Response): Promise<void> {
  const id = parseIdParam(req.params, 'Building');
  const body = createFloorBodySchema.parse(req.body);
  res.status(201).json({ floor: await createFloor(id, body) });
}
