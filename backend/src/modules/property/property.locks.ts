import type { Prisma } from '../../../generated/prisma/client.js';

// Row locks for the property tree. Global lock order (ARCHITECTURE §1):
// Building → Floor → Flat → Tenant, several rows of one level in id order.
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
