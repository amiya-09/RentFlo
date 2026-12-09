import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { isLiveStatus, liveLeaseWhere, occupancyWhere } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import type { Warning } from '../../lib/warnings.js';
import type { CreateFlatBody, ListFlatsQuery, UpdateFlatBody } from './flats.schemas.js';
import { archivedError } from '../../lib/archivalErrors.js';
import { lockBuildingForShare, lockFloorForShare } from './property.locks.js';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import {
  leaseListInclude,
  toLeaseMembers,
  toLeaseView,
  type LeaseMember,
  type LeaseView,
} from '../leases/leases.views.js';

// Flats (ARCHITECTURE §5 "Flats"). Owner-only (router guards).

// What every flat query loads with the row, in the same SQL query: the floor and building
// (for the summaries) and a count of live leases (occupied = count > 0).
//
// `satisfies Prisma.FlatInclude` checks the shape against Prisma's generated type and,
// unlike `: Prisma.FlatInclude`, keeps each `true` as the literal `true`. FlatGetPayload
// needs those literals to work out which fields the row has.
export const flatInclude = {
  floor: {
    select: {
      id: true,
      number: true,
      label: true,
      archivedAt: true,
      building: { select: { id: true, name: true, archivedAt: true } },
    },
  },
  _count: { select: { leases: { where: liveLeaseWhere } } },
} satisfies Prisma.FlatInclude;

// `typeof flatInclude` turns the value above into its type. FlatGetPayload<...> is
// Prisma's generated helper that computes the row type for that include, so FlatRow is
// "a Flat plus floor {id, number, label, archivedAt, building {...}} plus _count".
type FlatRow = Prisma.FlatGetPayload<{ include: typeof flatInclude }>;

export interface FlatView {
  id: string;
  floorId: string;
  number: string;
  bedrooms: number | null;
  areaSqft: number | null;
  defaultRentPaise: number | null;
  defaultDepositPaise: number | null;
  notes: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  occupied: boolean;
  // Without these, "101" in an Owner-wide list is ambiguous.
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
}

// Explicit copies, like the other views: a new column is never sent by accident.
export function toFlatView(row: FlatRow): FlatView {
  return {
    id: row.id,
    floorId: row.floorId,
    number: row.number,
    bedrooms: row.bedrooms,
    areaSqft: row.areaSqft,
    defaultRentPaise: row.defaultRentPaise,
    defaultDepositPaise: row.defaultDepositPaise,
    notes: row.notes,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    occupied: row._count.leases > 0,
    floor: { id: row.floor.id, number: row.floor.number, label: row.floor.label },
    building: { id: row.floor.building.id, name: row.floor.building.name },
  };
}

// The unique index Flat(floorId, number) decides same-floor duplicates, with no "does it
// exist?" query first. An archived flat keeps its number, hence the hint.
function flatNumberTaken(number: string): AppError {
  return new AppError(
    409,
    `Flat ${number} already exists on this floor (it may be archived). Unarchive it or use another number.`,
    'FLAT_NUMBER_TAKEN',
  );
}

function isFlatNumberTaken(err: unknown): boolean {
  return uniqueViolationIndex(err) === 'Flat_floorId_number_key';
}

// The same number on *other* floors of the building is allowed (a "101" on floors 1 and 2
// may be how the building is really numbered), but worth flagging. Archived flats count
// too, marked "(archived)": unarchiving one would bring the clash back.
//
// Runs in the caller's transaction, after the write. Two flats created at the same moment
// on two floors can each miss the other; that race is accepted (ARCHITECTURE §6).
async function numberWarnings(
  tx: Prisma.TransactionClient,
  flat: { number: string; floorId: string; buildingId: string },
): Promise<Warning[]> {
  const others = await tx.flat.findMany({
    where: {
      number: flat.number,
      floorId: { not: flat.floorId },
      floor: { buildingId: flat.buildingId },
    },
    select: { archivedAt: true, floor: { select: { number: true } } },
    orderBy: { floor: { number: 'asc' } },
  });
  if (others.length === 0) {
    return [];
  }
  const floors = others.map(
    (other) => `${other.floor.number}${other.archivedAt === null ? '' : ' (archived)'}`,
  );
  const where = floors.length === 1 ? `floor ${floors[0]}` : `floors ${joinList(floors)}`;
  return [
    {
      code: 'FLAT_NUMBER_IN_BUILDING',
      message: `Flat ${flat.number} also exists on ${where} of this building.`,
    },
  ];
}

// ["1", "2", "3"] → "1, 2 and 3"
function joinList(items: string[]): string {
  return items.length <= 1
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

// Oldest first (id ascending, the cursor order). Each filter is its own object inside an
// explicit AND, rather than spread into one object where two filters could overwrite
// each other's keys. All of them are in WHERE, so the cursor pages through the filtered set.
// GET /flats rows also say who lives there, so a flats grid needs no request per row. List
// only: create, update and archive answer with the plain FlatView. Lease_one_live_per_flat
// means there is at most one live lease; Prisma loads them for the whole page in one
// batched query per level (leases, roster, tenants, users), not one per flat.
const flatListInclude = {
  ...flatInclude,
  leases: {
    where: liveLeaseWhere,
    take: 1,
    select: { id: true, status: true, moveOutDate: true, tenants: leaseListInclude.tenants },
  },
} satisfies Prisma.FlatInclude;

type FlatListRow = Prisma.FlatGetPayload<{ include: typeof flatListInclude }>;

export interface FlatCurrentLease {
  id: string;
  status: LeaseStatus;
  moveOutDate: string | null; // YYYY-MM-DD, set under notice
  tenants: LeaseMember[]; // primary first, then by name
}

export interface FlatListItem extends FlatView {
  currentLease: FlatCurrentLease | null; // the ACTIVE or NOTICE lease; drafts don't count
}

function toFlatListItem(row: FlatListRow): FlatListItem {
  const live = row.leases[0];
  return {
    ...toFlatView(row),
    currentLease:
      live === undefined
        ? null
        : {
            id: live.id,
            status: live.status,
            moveOutDate: live.moveOutDate === null ? null : toDateOnly(live.moveOutDate),
            tenants: toLeaseMembers(live.tenants),
          },
  };
}

export async function listFlats(query: ListFlatsQuery): Promise<Page<FlatListItem>> {
  const rows = await prisma.flat.findMany({
    where: {
      AND: [
        query.floorId === undefined ? {} : { floorId: query.floorId },
        query.buildingId === undefined ? {} : { floor: { buildingId: query.buildingId } },
        query.archived ? {} : { archivedAt: null }, // the flat's own flag (see ARCHITECTURE)
        occupancyWhere(query.occupancy),
        pageWhere(query.cursor),
      ],
    },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    include: flatListInclude,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toFlatListItem), nextCursor: page.nextCursor };
}

export interface FlatDetail {
  flat: FlatView;
  floor: { id: string; number: number; label: string | null; archivedAt: Date | null };
  building: { id: string; name: string; archivedAt: Date | null };
  occupied: boolean;
  currentLease: LeaseView | null; // the ACTIVE or NOTICE lease; drafts don't count
  leaseHistory: LeaseView[]; // every lease of the flat, any status, newest first
}

// The flat's leases for the detail page, newest first: future drafts (the next tenant, a
// renewal), then the current lease, then past ones. Not paginated: a flat gets about one
// lease a year, so even decades of history are a few dozen rows (the full paged list is
// GET /leases?flatId=). One query per relation level, however many leases there are.
const flatDetailInclude = {
  ...flatInclude,
  leases: { include: leaseListInclude, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] },
} satisfies Prisma.FlatInclude;

// An archived flat is still readable (200). Later phases add maintenance requests and
// documents as new keys.
export async function getFlat(id: string): Promise<FlatDetail> {
  const row = await prisma.flat.findUnique({ where: { id }, include: flatDetailInclude });
  if (!row) {
    throw notFound('Flat');
  }
  const { building, ...floor } = row.floor;
  const leaseHistory = row.leases.map(toLeaseView);
  // Picked from the loaded history, so the two can't disagree.
  const currentLease = leaseHistory.find((lease) => isLiveStatus(lease.status)) ?? null;
  return {
    flat: toFlatView(row),
    floor,
    building,
    occupied: currentLease !== null,
    currentLease,
    leaseHistory,
  };
}

export async function createFlat(
  floorId: string,
  body: CreateFlatBody,
): Promise<{ flat: FlatView; warnings: Warning[] }> {
  try {
    return await prisma.$transaction(async (tx) => {
      // 1. Which building? Read without a lock: a floor's buildingId never changes (floor
      //    PATCH rejects it), so this can't go stale. Knowing it lets us lock the building
      //    *before* the floor, as the global lock order requires.
      const floorRef = await tx.floor.findUnique({
        where: { id: floorId },
        select: { buildingId: true },
      });
      if (!floorRef) {
        throw notFound('Floor');
      }
      // 2–3. Share-lock building, then floor: an archive of either now waits for our commit.
      const building = await lockBuildingForShare(tx, floorRef.buildingId);
      const floor = await lockFloorForShare(tx, floorId);
      // The floor was deleted between step 1 and the lock (possible once piece 10 adds hard
      // delete). Its building can only be gone if the floor is too (onDelete: Restrict).
      if (!building || !floor) {
        throw notFound('Floor');
      }
      // 4. The building first: if it's archived, that's the thing to unarchive.
      if (building.archivedAt !== null) {
        throw archivedError('building');
      }
      if (floor.archivedAt !== null) {
        throw archivedError('floor');
      }
      // 5. Insert (a same-floor duplicate fails here, P2002), then the advice.
      const row = await tx.flat.create({ data: { floorId, ...body }, include: flatInclude });
      const warnings = await numberWarnings(tx, {
        number: row.number,
        floorId,
        buildingId: floorRef.buildingId,
      });
      return { flat: toFlatView(row), warnings };
    });
  } catch (err) {
    if (isFlatNumberTaken(err)) {
      throw flatNumberTaken(body.number);
    }
    throw err;
  }
}

// No locks: this changes only the flat's own row (flats can't move floors). The same
// conditional update as buildings and floors decides 404 vs 409.
export async function updateFlat(
  id: string,
  body: UpdateFlatBody,
): Promise<{ flat: FlatView; warnings: Warning[] }> {
  try {
    return await prisma.$transaction(async (tx) => {
      // A live flat never sits under an archived floor or building (archive cascades
      // down; a child can't be unarchived under an archived parent), so checking the flat
      // alone is enough.
      const { count } = await tx.flat.updateMany({ where: { id, archivedAt: null }, data: body });
      const row = await tx.flat.findUnique({ where: { id }, include: flatInclude });
      if (!row) {
        throw notFound('Flat');
      }
      if (count === 0) {
        throw archivedError('flat');
      }
      // Warn only when the number was changed: editing the rent shouldn't repeat an old warning.
      const warnings =
        body.number === undefined
          ? []
          : await numberWarnings(tx, {
              number: row.number,
              floorId: row.floorId,
              buildingId: row.floor.building.id,
            });
      return { flat: toFlatView(row), warnings };
    });
  } catch (err) {
    if (isFlatNumberTaken(err) && body.number !== undefined) {
      throw flatNumberTaken(body.number);
    }
    throw err;
  }
}
