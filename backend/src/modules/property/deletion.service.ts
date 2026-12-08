import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import { recordAudits, type AuditEntry } from '../../lib/audit.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { foreignKeyViolation } from '../../lib/prismaErrors.js';
import { buildingIdOfFloor, lockFlatAndParents } from './archival.service.js';
import { toBuildingView } from './buildings.service.js';
import { flatInclude, toFlatView } from './flats.service.js';
import { toFloorView } from './floors.service.js';
import { deleteBlockedError } from '../../lib/archivalErrors.js';
import {
  lockBuildingForShare,
  lockBuildingForUpdate,
  lockFlatsOfBuildingForUpdate,
  lockFlatsOfFloorForUpdate,
  lockFloorForUpdate,
  lockFloorsOfBuildingForUpdate,
} from './property.locks.js';

// Hard delete for buildings, floors and flats (SPEC rule 6, ARCHITECTURE §5 "Hard
// delete"). It exists to undo data-entry mistakes; anything with history is archived instead.
//
// Deleting a building or floor also deletes its floors and flats, in one transaction:
// flats first, then floors, then the target. There's no "does it have history?" query.
// Every relation is onDelete: Restrict, so if a lease, expense, maintenance request,
// document or announcement refers to any of those rows, Postgres refuses the DELETE
// (P2003), the whole transaction rolls back, and we answer 409 DELETE_BLOCKED. The
// database is the authority, so no history can be lost, even to a race.
//
// Locks are the archive's (property.locks.ts): ancestors FOR SHARE, the target and
// everything under it FOR UPDATE. A flat being created on a floor we're deleting waits for
// our commit, then finds the floor gone and gets 404.

// Which history a violated foreign key stands for, for the 409 message. Floor_buildingId_fkey
// and Flat_floorId_fkey are absent: the cascade deletes those children first.
const HISTORY_BY_CONSTRAINT: Record<string, string> = {
  Lease_flatId_fkey: 'leases',
  Expense_flatId_fkey: 'expenses',
  Expense_buildingId_fkey: 'expenses',
  MaintenanceRequest_flatId_fkey: 'maintenance requests',
  MaintenanceRequest_buildingId_fkey: 'maintenance requests',
  Document_flatId_fkey: 'documents',
  Document_buildingId_fkey: 'documents',
  Announcement_buildingId_fkey: 'announcements',
};

// Runs `deleteInTx` in a transaction and turns a foreign-key violation into a 409.
async function deleteOrExplain(
  what: 'building' | 'floor' | 'flat',
  deleteInTx: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<void> {
  try {
    await prisma.$transaction(deleteInTx);
  } catch (err) {
    const constraint = foreignKeyViolation(err);
    if (constraint !== undefined) {
      throw deleteBlockedError(what, HISTORY_BY_CONSTRAINT[constraint]);
    }
    throw err;
  }
}

// A view as plain JSON for the audit row's `before` (Dates become ISO strings), since the
// row itself will be gone. JSON.stringify accepts any value; parsing it back gives JSON.
function snapshot(view: object): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(view)) as Prisma.InputJsonObject;
}

type Entity = AuditEntry['entityType'];

// One ENTITY_DELETED row per deleted entity (rule 8): the parent with the cascade counts,
// each child with `cascadeFrom` naming the parent.
function deletionAudits(
  claims: AccessTokenClaims,
  ip: string,
  parent: { entityType: Entity; id: string; before: Prisma.InputJsonObject },
  cascade: Prisma.InputJsonObject | null,
  children: { entityType: Entity; id: string; before: Prisma.InputJsonObject }[],
): AuditEntry[] {
  const base = {
    actorType: claims.role,
    actorUserId: claims.userId,
    action: 'ENTITY_DELETED' as const,
    ip,
  };
  const cascadeFrom = { entityType: parent.entityType, entityId: parent.id };
  return [
    {
      ...base,
      entityType: parent.entityType,
      entityId: parent.id,
      before: parent.before,
      ...(cascade === null ? {} : { after: { cascade } }),
    },
    ...children.map((child) => ({
      ...base,
      entityType: child.entityType,
      entityId: child.id,
      before: child.before,
      after: { cascadeFrom },
    })),
  ];
}

export async function deleteBuilding(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<void> {
  await deleteOrExplain('building', async (tx) => {
    if (!(await lockBuildingForUpdate(tx, id))) {
      throw notFound('Building');
    }
    await lockFloorsOfBuildingForUpdate(tx, id);
    await lockFlatsOfBuildingForUpdate(tx, id);

    const building = await tx.building.findUniqueOrThrow({ where: { id } });
    const floors = await tx.floor.findMany({ where: { buildingId: id }, orderBy: { id: 'asc' } });
    const flats = await tx.flat.findMany({
      where: { floor: { buildingId: id } },
      include: flatInclude,
      orderBy: { id: 'asc' },
    });

    await tx.flat.deleteMany({ where: { floor: { buildingId: id } } });
    await tx.floor.deleteMany({ where: { buildingId: id } });
    await tx.building.delete({ where: { id } });

    await recordAudits(
      tx,
      deletionAudits(
        claims,
        ip,
        { entityType: 'BUILDING', id, before: snapshot(toBuildingView(building)) },
        { floors: floors.length, flats: flats.length },
        [
          ...floors.map((floor) => ({
            entityType: 'FLOOR' as const,
            id: floor.id,
            before: snapshot(toFloorView(floor)),
          })),
          ...flats.map((flat) => ({
            entityType: 'FLAT' as const,
            id: flat.id,
            before: snapshot(toFlatView(flat)),
          })),
        ],
      ),
    );
  });
}

export async function deleteFloor(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<void> {
  await deleteOrExplain('floor', async (tx) => {
    const buildingId = await buildingIdOfFloor(tx, id);
    const building = await lockBuildingForShare(tx, buildingId);
    if (!building || !(await lockFloorForUpdate(tx, id))) {
      throw notFound('Floor');
    }
    await lockFlatsOfFloorForUpdate(tx, id);

    const floor = await tx.floor.findUniqueOrThrow({ where: { id } });
    const flats = await tx.flat.findMany({
      where: { floorId: id },
      include: flatInclude,
      orderBy: { id: 'asc' },
    });

    await tx.flat.deleteMany({ where: { floorId: id } });
    await tx.floor.delete({ where: { id } });

    await recordAudits(
      tx,
      deletionAudits(
        claims,
        ip,
        { entityType: 'FLOOR', id, before: snapshot(toFloorView(floor)) },
        { flats: flats.length },
        flats.map((flat) => ({
          entityType: 'FLAT' as const,
          id: flat.id,
          before: snapshot(toFlatView(flat)),
        })),
      ),
    );
  });
}

export async function deleteFlat(id: string, claims: AccessTokenClaims, ip: string): Promise<void> {
  await deleteOrExplain('flat', async (tx) => {
    await lockFlatAndParents(tx, id); // 404 "Flat not found" if it's gone
    const flat = await tx.flat.findUniqueOrThrow({ where: { id }, include: flatInclude });
    await tx.flat.delete({ where: { id } });
    await recordAudits(
      tx,
      deletionAudits(
        claims,
        ip,
        { entityType: 'FLAT', id, before: snapshot(toFlatView(flat)) },
        null,
        [],
      ),
    );
  });
}
