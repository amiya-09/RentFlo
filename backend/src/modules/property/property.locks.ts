import type { Prisma } from '../../../generated/prisma/client.js';

// Row locks for the property tree. Global lock order (ARCHITECTURE §1):
// Building → Floor → Flat → Tenant → Lease, several rows of one level in id order.
//
// FOR SHARE: other transactions may also share-lock the row (two floor creations in one
// building don't wait for each other), but an UPDATE of it, such as archiving the
// building, waits until we commit. A plain foreign key isn't enough: inserting a Floor
// takes only a KEY SHARE lock on its Building, which doesn't block an UPDATE of
// archivedAt, so "check not archived, then insert" could interleave with an archive.
//
// Returns the building's archivedAt, or null if there is no such building.
export async function lockBuildingForShare(
  tx: Prisma.TransactionClient,
  buildingId: string,
): Promise<{ archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT "archivedAt" FROM "Building" WHERE id = ${buildingId}::uuid FOR SHARE`;
  return rows[0] ?? null;
}

// Same idea one level down: a flat creation share-locks its floor (after the building),
// so archiving the floor waits for the new flat to commit.
//
// Returns the floor's archivedAt, or null if there is no such floor.
export async function lockFloorForShare(
  tx: Prisma.TransactionClient,
  floorId: string,
): Promise<{ archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT "archivedAt" FROM "Floor" WHERE id = ${floorId}::uuid FOR SHARE`;
  return rows[0] ?? null;
}

// A lease creation share-locks its flat (ARCHITECTURE §1, rule 1). The flat is enough on
// its own: every building, floor or flat archive takes the flat FOR UPDATE, so it waits
// for the new lease, and a live flat never sits under an archived parent.
//
// Returns the flat's number (for messages) and archivedAt, or null if there is no such flat.
export async function lockFlatForShare(
  tx: Prisma.TransactionClient,
  flatId: string,
): Promise<{ number: string; archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ number: string; archivedAt: Date | null }[]>`
    SELECT number, "archivedAt" FROM "Flat" WHERE id = ${flatId}::uuid FOR SHARE`;
  return rows[0] ?? null;
}

// ── FOR UPDATE: the rows an archive, unarchive or delete is about to change ──
//
// Rule: ancestors FOR SHARE, the target and everything under it FOR UPDATE, taken before
// any check and before the clock is read. FOR UPDATE because these rows will be updated:
// taking FOR SHARE first and upgrading at the UPDATE deadlocks when two transactions both
// hold the share lock (each waits for the other to release it). It also conflicts with the
// KEY SHARE lock a new Floor, Flat or Lease takes on its parent, so nothing new can appear
// underneath while the archive guard runs.
//
// The *Of* helpers lock many rows in id order: Postgres takes the locks as rows come out of
// ORDER BY, so two cascades over the same building queue instead of deadlocking.

export async function lockBuildingForUpdate(
  tx: Prisma.TransactionClient,
  buildingId: string,
): Promise<{ archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT "archivedAt" FROM "Building" WHERE id = ${buildingId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

export async function lockFloorForUpdate(
  tx: Prisma.TransactionClient,
  floorId: string,
): Promise<{ archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT "archivedAt" FROM "Floor" WHERE id = ${floorId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

export async function lockFlatForUpdate(
  tx: Prisma.TransactionClient,
  flatId: string,
): Promise<{ archivedAt: Date | null } | null> {
  const rows = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT "archivedAt" FROM "Flat" WHERE id = ${flatId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

// Every floor of the building, archived or not.
export async function lockFloorsOfBuildingForUpdate(
  tx: Prisma.TransactionClient,
  buildingId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM "Floor" WHERE "buildingId" = ${buildingId}::uuid ORDER BY id FOR UPDATE`;
}

// Every flat of the building. `FOR UPDATE OF f` locks the flat rows only, not the floors
// joined to find them (those were locked just before, by the helper above).
export async function lockFlatsOfBuildingForUpdate(
  tx: Prisma.TransactionClient,
  buildingId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT f.id FROM "Flat" f JOIN "Floor" fl ON fl.id = f."floorId"
    WHERE fl."buildingId" = ${buildingId}::uuid ORDER BY f.id FOR UPDATE OF f`;
}

export async function lockFlatsOfFloorForUpdate(
  tx: Prisma.TransactionClient,
  floorId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM "Flat" WHERE "floorId" = ${floorId}::uuid ORDER BY id FOR UPDATE`;
}
