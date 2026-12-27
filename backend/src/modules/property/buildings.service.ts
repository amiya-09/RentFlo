import type { Building } from '../../../generated/prisma/client.js';
import { clearAnalyticsCache } from '../../lib/analyticsCache.js';
import { notFound } from '../../lib/AppError.js';
import { pageWhere, toPage, type Page, type PageQuery } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import type { CreateBuildingBody, UpdateBuildingBody } from './buildings.schemas.js';
import { listFloors, type FloorView } from './floors.service.js';
import { archivedError } from '../../lib/archivalErrors.js';

// Buildings (ARCHITECTURE §5 "Buildings, floors, flats"). Owner-only (router guard).

export interface BuildingView {
  id: string;
  name: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  pincode: string;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// Explicit copies, like toTenantView: a new column is never sent by accident.
export function toBuildingView(row: Building): BuildingView {
  return {
    id: row.id,
    name: row.name,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    city: row.city,
    state: row.state,
    pincode: row.pincode,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Oldest first (id ascending, the cursor order). Archived buildings only when asked for.
export async function listBuildings(
  query: PageQuery & { archived: boolean },
): Promise<Page<BuildingView>> {
  const rows = await prisma.building.findMany({
    where: { ...(query.archived ? {} : { archivedAt: null }), ...pageWhere(query.cursor) },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toBuildingView), nextCursor: page.nextCursor };
}

export async function createBuilding(body: CreateBuildingBody): Promise<BuildingView> {
  const building = await prisma.building.create({ data: body });
  await clearAnalyticsCache(); // no transaction here, which would have done it (lib/prisma.ts)
  return toBuildingView(building);
}

// An archived building is still readable (200 with archivedAt set); only edits are refused.
export async function getBuilding(
  id: string,
  includeArchivedFloors: boolean,
): Promise<{ building: BuildingView; floors: FloorView[] }> {
  const row = await prisma.building.findUnique({ where: { id } });
  if (!row) {
    throw notFound('Building');
  }
  return {
    building: toBuildingView(row),
    floors: await listFloors(id, includeArchivedFloors),
  };
}

export async function updateBuilding(id: string, body: UpdateBuildingBody): Promise<BuildingView> {
  return prisma.$transaction(async (tx) => {
    // Conditional: only a live building is changed. If an archive commits first, Postgres
    // re-checks `archivedAt IS NULL` after waiting for it, finds the row archived and
    // changes nothing, so an edit can't land in a just-archived building.
    const { count } = await tx.building.updateMany({ where: { id, archivedAt: null }, data: body });
    const row = await tx.building.findUnique({ where: { id } });
    if (!row) {
      throw notFound('Building');
    }
    if (count === 0) {
      throw archivedError('building');
    }
    return toBuildingView(row);
  });
}
