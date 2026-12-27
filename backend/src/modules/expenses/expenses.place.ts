import type { Prisma } from '../../../generated/prisma/client.js';
import { atField, notFound, validationFailed, type ErrorDetail } from '../../lib/AppError.js';
import { lockBuildingForShare, lockFlatForShare } from '../property/property.locks.js';

// What an expense is for: a building, one of its flats, a maintenance request, or none of them.
// A flat and a request each say which building they're in, so the three can't disagree.

export interface ExpensePlace {
  buildingId: string | null;
  flatId: string | null;
  maintenanceRequestId: string | null;
}

function wrong(field: keyof ExpensePlace, message: string): Error {
  const detail: ErrorDetail = { path: [field], message };
  return validationFailed([detail]);
}

// Fills in what follows from the rest, and refuses what doesn't fit together. Archived places are
// fine (SPEC rule 7): last month's repair is still a cost after the building is sold.
//
// Building before Flat, FOR SHARE, as the order of locks asks (ARCHITECTURE §1): neither can be
// deleted before the expense that names it is in.
export async function resolvePlace(
  tx: Prisma.TransactionClient,
  asked: ExpensePlace,
): Promise<ExpensePlace> {
  let { buildingId, flatId } = asked;
  const { maintenanceRequestId } = asked;

  if (maintenanceRequestId !== null) {
    const request = await tx.maintenanceRequest.findUnique({
      where: { id: maintenanceRequestId },
      select: { buildingId: true, flatId: true, number: true },
    });
    if (request === null) {
      throw atField(notFound('Maintenance request'), ['maintenanceRequestId']);
    }
    buildingId ??= request.buildingId;
    flatId ??= request.flatId;
    if (buildingId !== request.buildingId) {
      throw wrong('maintenanceRequestId', `Request #${request.number} is in another building.`);
    }
    if (request.flatId !== null && flatId !== request.flatId) {
      throw wrong('maintenanceRequestId', `Request #${request.number} is about another flat.`);
    }
  }
  if (flatId !== null) {
    const flat = await tx.flat.findUnique({
      where: { id: flatId },
      select: { floor: { select: { buildingId: true } } },
    });
    if (flat === null) {
      throw atField(notFound('Flat'), ['flatId']);
    }
    buildingId ??= flat.floor.buildingId;
    if (buildingId !== flat.floor.buildingId) {
      throw wrong('flatId', 'This flat is in another building.');
    }
  }
  if (buildingId !== null && (await lockBuildingForShare(tx, buildingId)) === null) {
    throw atField(notFound('Building'), ['buildingId']);
  }
  if (flatId !== null && (await lockFlatForShare(tx, flatId)) === null) {
    throw atField(notFound('Flat'), ['flatId']); // deleted while we waited
  }
  return { buildingId, flatId, maintenanceRequestId };
}
