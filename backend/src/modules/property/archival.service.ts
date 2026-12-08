import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuditAction, AuditEntity } from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { recordAudits, type AuditEntry } from '../../lib/audit.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { ARCHIVE_BLOCKING_LEASE_STATUSES } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { toBuildingView, type BuildingView } from './buildings.service.js';
import { flatInclude, toFlatView, type FlatView } from './flats.service.js';
import { toFloorView, type FloorView } from './floors.service.js';
import {
  alreadyArchivedError,
  archiveBlockedError,
  archivedError,
  notArchivedError,
} from '../../lib/archivalErrors.js';
import {
  lockBuildingForShare,
  lockBuildingForUpdate,
  lockFlatForUpdate,
  lockFlatsOfBuildingForUpdate,
  lockFlatsOfFloorForUpdate,
  lockFloorForShare,
  lockFloorForUpdate,
  lockFloorsOfBuildingForUpdate,
} from './property.locks.js';

// Archive and unarchive for buildings, floors and flats (SPEC rule 6, ARCHITECTURE §5
// "Archival"). Owner-only (router guards). Every action runs in one transaction:
//   1. lock: ancestors FOR SHARE, the target and everything under it FOR UPDATE, in the
//      global order Building → Floors → Flats (property.locks.ts);
//   2. check: exists (404), state (409), and for archive the lease guard;
//   3. read the clock once, write, and audit each changed row (rule 8).
//
// Cascade archive writes ONE Date to the parent and to every child that isn't already
// archived. Unarchive restores the parent and only the children whose archivedAt equals
// the parent's, so a child archived separately earlier keeps its own stamp and stays
// archived. Equality is exact end to end: a JS Date holds milliseconds, Prisma sends them,
// and the columns are TIMESTAMP(3), which store exactly three fractional digits. The stamp
// is never produced by SQL now() (microseconds, rounded on storage), and the value compared
// on unarchive is read back through the Prisma client, the same path that wrote it.

type Level = 'building' | 'floor' | 'flat';

// A Record keyed by a union: the compiler requires an entry for *every* member of Level,
// so adding a level without mapping it to its audit entity type fails to compile.
const AUDIT_ENTITY: Record<Level, AuditEntity> = {
  building: 'BUILDING',
  floor: 'FLOOR',
  flat: 'FLAT',
};

// Who did it, for the audit rows.
interface Actor {
  claims: AccessTokenClaims;
  ip: string;
}

// The children a cascade changed, sorted by id.
interface Changed {
  floorIds: string[];
  flatIds: string[];
}

const BLOCKING_LIST_MAX = 10;

// The archive guard: no flat in scope may have an ACTIVE, NOTICE or DRAFT lease. Runs after
// the locks: the flats are held FOR UPDATE, which conflicts with the KEY SHARE lock a new
// lease takes on its flat, so no lease can appear between this check and our commit.
// Archived flats are checked too (they can't have such a lease, but the query needn't care).
async function assertNothingBlocksArchive(
  tx: Prisma.TransactionClient,
  level: Level,
  flatScope: Prisma.FlatWhereInput,
): Promise<void> {
  const blocking = await tx.lease.findMany({
    where: { status: { in: [...ARCHIVE_BLOCKING_LEASE_STATUSES] }, flat: flatScope },
    select: {
      status: true,
      flat: { select: { number: true, floor: { select: { number: true } } } },
    },
    orderBy: [
      { flat: { floor: { number: 'asc' } } },
      { flat: { number: 'asc' } },
      { status: 'asc' },
    ],
  });
  if (blocking.length === 0) {
    return;
  }
  if (level === 'flat') {
    const statuses = blocking.map((lease) => lease.status).join(', ');
    throw archiveBlockedError(
      `Can't archive this flat while it has an active, notice or draft lease (${statuses}). End or cancel it first.`,
    );
  }
  const shown = blocking
    .slice(0, BLOCKING_LIST_MAX)
    .map((lease) => `${lease.flat.number} (floor ${lease.flat.floor.number}, ${lease.status})`);
  const more = blocking.length - shown.length;
  throw archiveBlockedError(
    `Can't archive this ${level} while flats in it have active, notice or draft leases: ` +
      `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}. End or cancel those leases first.`,
  );
}

// One audit row per changed entity: the parent, then each child (rule 8). One row per
// entity because the audit index is (entityType, entityId, createdAt): a flat's own
// history should show that its building's cascade archived it.
function archivalAudits(
  actor: Actor,
  action: Extract<AuditAction, 'ENTITY_ARCHIVED' | 'ENTITY_UNARCHIVED'>,
  parent: { level: Level; id: string },
  at: Date,
  changed: Changed | null, // null for a flat (nothing underneath)
): AuditEntry[] {
  const live = { archivedAt: null };
  const archived = { archivedAt: at.toISOString() };
  const [before, after] = action === 'ENTITY_ARCHIVED' ? [live, archived] : [archived, live];
  const base = {
    actorType: actor.claims.role,
    actorUserId: actor.claims.userId,
    action,
    ip: actor.ip,
  };

  const parentRow: AuditEntry = {
    ...base,
    entityType: AUDIT_ENTITY[parent.level],
    entityId: parent.id,
    before,
    after:
      changed === null
        ? after
        : parent.level === 'building'
          ? {
              ...after,
              cascade: { floors: changed.floorIds.length, flats: changed.flatIds.length },
            }
          : { ...after, cascade: { flats: changed.flatIds.length } },
  };
  const cascadeFrom = { entityType: AUDIT_ENTITY[parent.level], entityId: parent.id };
  const childRow = (level: Level, entityId: string): AuditEntry => ({
    ...base,
    entityType: AUDIT_ENTITY[level],
    entityId,
    before,
    after: { ...after, cascadeFrom },
  });
  return [
    parentRow,
    ...(changed?.floorIds ?? []).map((id) => childRow('floor', id)),
    ...(changed?.flatIds ?? []).map((id) => childRow('flat', id)),
  ];
}

function sortedIds(rows: { id: string }[]): string[] {
  return rows.map((row) => row.id).sort();
}

// ── Buildings ──

export interface BuildingArchival {
  building: BuildingView;
  cascade: { floors: number; flats: number };
}

export async function archiveBuilding(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<BuildingArchival> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockBuildingForUpdate(tx, id);
    if (!locked) {
      throw notFound('Building');
    }
    if (locked.archivedAt !== null) {
      throw alreadyArchivedError('building');
    }
    await lockFloorsOfBuildingForUpdate(tx, id);
    await lockFlatsOfBuildingForUpdate(tx, id);
    await assertNothingBlocksArchive(tx, 'building', { floor: { buildingId: id } });

    const at = new Date(); // once, after the locks: the one stamp for the whole cascade
    // `archivedAt: null`: a child archived earlier keeps its own stamp (see the top).
    const flats = await tx.flat.updateManyAndReturn({
      where: { floor: { buildingId: id }, archivedAt: null },
      data: { archivedAt: at },
      select: { id: true },
    });
    const floors = await tx.floor.updateManyAndReturn({
      where: { buildingId: id, archivedAt: null },
      data: { archivedAt: at },
      select: { id: true },
    });
    const building = await tx.building.update({ where: { id }, data: { archivedAt: at } });

    const changed = { floorIds: sortedIds(floors), flatIds: sortedIds(flats) };
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_ARCHIVED', { level: 'building', id }, at, changed),
    );
    return {
      building: toBuildingView(building),
      cascade: { floors: floors.length, flats: flats.length },
    };
  });
}

export async function unarchiveBuilding(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<BuildingArchival> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockBuildingForUpdate(tx, id))) {
      throw notFound('Building');
    }
    await lockFloorsOfBuildingForUpdate(tx, id);
    await lockFlatsOfBuildingForUpdate(tx, id);
    // The stamp to match, read through Prisma (the path that wrote it), not $queryRaw.
    const { archivedAt: at } = await tx.building.findUniqueOrThrow({
      where: { id },
      select: { archivedAt: true },
    });
    if (at === null) {
      throw notArchivedError('building');
    }

    // Exactly the cascade's children: equality, not "close to".
    const flats = await tx.flat.updateManyAndReturn({
      where: { floor: { buildingId: id }, archivedAt: at },
      data: { archivedAt: null },
      select: { id: true },
    });
    const floors = await tx.floor.updateManyAndReturn({
      where: { buildingId: id, archivedAt: at },
      data: { archivedAt: null },
      select: { id: true },
    });
    const building = await tx.building.update({ where: { id }, data: { archivedAt: null } });

    const changed = { floorIds: sortedIds(floors), flatIds: sortedIds(flats) };
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_UNARCHIVED', { level: 'building', id }, at, changed),
    );
    return {
      building: toBuildingView(building),
      cascade: { floors: floors.length, flats: flats.length },
    };
  });
}

// ── Floors ──

export interface FloorArchival {
  floor: FloorView;
  cascade: { flats: number };
}

// The floor's buildingId, read without a lock so the building can be locked first (global
// order). Safe: a floor's building never changes. Also used by hard delete.
export async function buildingIdOfFloor(
  tx: Prisma.TransactionClient,
  floorId: string,
): Promise<string> {
  const ref = await tx.floor.findUnique({ where: { id: floorId }, select: { buildingId: true } });
  if (!ref) {
    throw notFound('Floor');
  }
  return ref.buildingId;
}

export async function archiveFloor(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<FloorArchival> {
  return prisma.$transaction(async (tx) => {
    const buildingId = await buildingIdOfFloor(tx, id);
    const building = await lockBuildingForShare(tx, buildingId);
    const locked = await lockFloorForUpdate(tx, id);
    if (!building || !locked) {
      throw notFound('Floor'); // deleted since the unlocked read (piece 10b)
    }
    // A floor in an archived building is archived too (the cascade), so this also covers that.
    if (locked.archivedAt !== null) {
      throw alreadyArchivedError('floor');
    }
    await lockFlatsOfFloorForUpdate(tx, id);
    await assertNothingBlocksArchive(tx, 'floor', { floorId: id });

    const at = new Date();
    const flats = await tx.flat.updateManyAndReturn({
      where: { floorId: id, archivedAt: null },
      data: { archivedAt: at },
      select: { id: true },
    });
    const floor = await tx.floor.update({ where: { id }, data: { archivedAt: at } });

    const changed = { floorIds: [], flatIds: sortedIds(flats) };
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_ARCHIVED', { level: 'floor', id }, at, changed),
    );
    return { floor: toFloorView(floor), cascade: { flats: flats.length } };
  });
}

export async function unarchiveFloor(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<FloorArchival> {
  return prisma.$transaction(async (tx) => {
    const buildingId = await buildingIdOfFloor(tx, id);
    // FOR SHARE on the parent: a building archive (FOR UPDATE) waits until we commit, so the
    // "building is live" check below still holds when we do.
    const building = await lockBuildingForShare(tx, buildingId);
    if (!building || !(await lockFloorForUpdate(tx, id))) {
      throw notFound('Floor');
    }
    await lockFlatsOfFloorForUpdate(tx, id);
    const { archivedAt: at } = await tx.floor.findUniqueOrThrow({
      where: { id },
      select: { archivedAt: true },
    });
    if (at === null) {
      throw notArchivedError('floor');
    }
    if (building.archivedAt !== null) {
      throw archivedError('building'); // a child can't be unarchived under an archived parent
    }

    const flats = await tx.flat.updateManyAndReturn({
      where: { floorId: id, archivedAt: at },
      data: { archivedAt: null },
      select: { id: true },
    });
    const floor = await tx.floor.update({ where: { id }, data: { archivedAt: null } });

    const changed = { floorIds: [], flatIds: sortedIds(flats) };
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_UNARCHIVED', { level: 'floor', id }, at, changed),
    );
    return { floor: toFloorView(floor), cascade: { flats: flats.length } };
  });
}

// ── Flats ──

// Locks a flat's building and floor FOR SHARE and the flat FOR UPDATE, in that order. The
// flat's floor and the floor's building never change, so the unlocked read is safe.
export async function lockFlatAndParents(
  tx: Prisma.TransactionClient,
  flatId: string,
): Promise<{
  buildingArchivedAt: Date | null;
  floorArchivedAt: Date | null;
  archivedAt: Date | null;
}> {
  const ref = await tx.flat.findUnique({
    where: { id: flatId },
    select: { floorId: true, floor: { select: { buildingId: true } } },
  });
  if (!ref) {
    throw notFound('Flat');
  }
  const building = await lockBuildingForShare(tx, ref.floor.buildingId);
  const floor = await lockFloorForShare(tx, ref.floorId);
  const flat = await lockFlatForUpdate(tx, flatId);
  if (!building || !floor || !flat) {
    throw notFound('Flat');
  }
  return {
    buildingArchivedAt: building.archivedAt,
    floorArchivedAt: floor.archivedAt,
    archivedAt: flat.archivedAt,
  };
}

export async function archiveFlat(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ flat: FlatView }> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockFlatAndParents(tx, id);
    if (locked.archivedAt !== null) {
      throw alreadyArchivedError('flat');
    }
    await assertNothingBlocksArchive(tx, 'flat', { id });

    const at = new Date();
    const flat = await tx.flat.update({
      where: { id },
      data: { archivedAt: at },
      include: flatInclude,
    });
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_ARCHIVED', { level: 'flat', id }, at, null),
    );
    return { flat: toFlatView(flat) };
  });
}

export async function unarchiveFlat(
  id: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<{ flat: FlatView }> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockFlatAndParents(tx, id);
    const { archivedAt: at } = await tx.flat.findUniqueOrThrow({
      where: { id },
      select: { archivedAt: true },
    });
    if (at === null) {
      throw notArchivedError('flat');
    }
    // The building first: if it's archived, that's the thing to unarchive.
    if (locked.buildingArchivedAt !== null) {
      throw archivedError('building');
    }
    if (locked.floorArchivedAt !== null) {
      throw archivedError('floor');
    }

    const flat = await tx.flat.update({
      where: { id },
      data: { archivedAt: null },
      include: flatInclude,
    });
    await recordAudits(
      tx,
      archivalAudits({ claims, ip }, 'ENTITY_UNARCHIVED', { level: 'flat', id }, at, null),
    );
    return { flat: toFlatView(flat) };
  });
}
