import type { Floor } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import type { CreateFloorBody, UpdateFloorBody } from './floors.schemas.js';
import { archivedError } from '../../lib/archivalErrors.js';
import { lockBuildingForShare } from './property.locks.js';

// Floors of a building (ARCHITECTURE §5 "Buildings, floors, flats"). Owner-only.

export interface FloorView {
  id: string;
  buildingId: string;
  number: number;
  label: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toFloorView(row: Floor): FloorView {
  return {
    id: row.id,
    buildingId: row.buildingId,
    number: row.number,
    label: row.label,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// The unique index Floor(buildingId, number) decides duplicates; there is no "does it
// exist?" query first, which two requests could both pass. An archived floor keeps its
// number, hence the hint in the message.
function floorNumberTaken(number: number): AppError {
  return new AppError(
    409,
    `Floor ${number} already exists in this building (it may be archived). Unarchive it or use another number.`,
    'FLOOR_NUMBER_TAKEN',
  );
}

function isFloorNumberTaken(err: unknown): boolean {
  return uniqueViolationIndex(err) === 'Floor_buildingId_number_key';
}

// Every floor of the building, sorted by number (basement, ground, 1, 2, ...). Not
// paginated: at most 206 floors (-5..200). The caller checks the building exists.
export async function listFloors(
  buildingId: string,
  includeArchived: boolean,
): Promise<FloorView[]> {
  const rows = await prisma.floor.findMany({
    where: { buildingId, ...(includeArchived ? {} : { archivedAt: null }) },
    orderBy: { number: 'asc' },
  });
  return rows.map(toFloorView);
}

// GET /buildings/:id/floors: 404 for an unknown building; an archived one still lists.
export async function listFloorsOfBuilding(
  buildingId: string,
  includeArchived: boolean,
): Promise<FloorView[]> {
  const exists = await prisma.building.findUnique({
    where: { id: buildingId },
    select: { id: true },
  });
  if (!exists) {
    throw notFound('Building');
  }
  return listFloors(buildingId, includeArchived);
}

export async function createFloor(buildingId: string, body: CreateFloorBody): Promise<FloorView> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Share-lock the building first (global lock order), so an archive can't commit
      // between our "not archived" check and our insert.
      const building = await lockBuildingForShare(tx, buildingId);
      if (!building) {
        throw notFound('Building');
      }
      if (building.archivedAt !== null) {
        throw archivedError('building');
      }
      const floor = await tx.floor.create({ data: { buildingId, ...body } });
      return toFloorView(floor);
    });
  } catch (err) {
    if (isFloorNumberTaken(err)) {
      throw floorNumberTaken(body.number);
    }
    throw err;
  }
}

export async function updateFloor(id: string, body: UpdateFloorBody): Promise<FloorView> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Same conditional update as buildings. A live floor never sits under an archived
      // building: archiving cascades down, and a floor can't be unarchived while its
      // building is archived (piece 10), so checking the floor alone is enough.
      const { count } = await tx.floor.updateMany({ where: { id, archivedAt: null }, data: body });
      const row = await tx.floor.findUnique({ where: { id } });
      if (!row) {
        throw notFound('Floor');
      }
      if (count === 0) {
        throw archivedError('floor');
      }
      return toFloorView(row);
    });
  } catch (err) {
    if (isFloorNumberTaken(err) && body.number !== undefined) {
      throw floorNumberTaken(body.number);
    }
    throw err;
  }
}
