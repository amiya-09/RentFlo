import type { Prisma } from '../../../generated/prisma/client.js';
import { atField, notFound } from '../../lib/AppError.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { lockLiveLeaseOfFlatForShare } from '../leases/leases.locks.js';
import { lockBuildingForShare, lockFlatForShare } from '../property/property.locks.js';
import { assertTakesRequests, findRaised, raiseRequest, type Place } from './maintenance.raise.js';
import { NOT_FINISHED_STATUSES, notAllowed, ownerActions } from './maintenance.rules.js';
import type { OwnerAction } from './maintenance.rules.js';
import type {
  CreateRequestBody,
  ListRequestsQuery,
  StartBody,
  UpdateRequestBody,
} from './maintenance.schemas.js';
import {
  requestDetailSelect,
  requestListSelect,
  toRequestDetail,
  toRequestListItem,
  type RequestDetail,
  type RequestListItem,
} from './maintenance.views.js';
import {
  addComment,
  lockRequest,
  moveRequest,
  type Actor,
  type LockedRequest,
} from './maintenance.write.js';

// The Owner's side of maintenance requests (SPEC rule 4, ARCHITECTURE §5 "Maintenance").

type Filters = Partial<Omit<ListRequestsQuery, 'limit' | 'cursor'>>;

export function openWhere(open: boolean | undefined): Prisma.MaintenanceRequestWhereInput {
  const statuses = [...NOT_FINISHED_STATUSES];
  if (open === undefined) return {};
  return { status: open ? { in: statuses } : { notIn: statuses } };
}

export function requestWhere(filters: Filters): Prisma.MaintenanceRequestWhereInput {
  const { open, ...exact } = filters; // Prisma ignores the ones that are undefined
  return { AND: [openWhere(open), exact] };
}

// Newest first, as the other lists the Owner works through.
export async function listRequests({
  limit,
  cursor,
  ...filters
}: ListRequestsQuery): Promise<Page<RequestListItem>> {
  const rows = await prisma.maintenanceRequest.findMany({
    where: { AND: [requestWhere(filters), pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: requestListSelect,
  });
  const page = toPage(rows, limit);
  return { items: page.items.map(toRequestListItem), nextCursor: page.nextCursor };
}

export async function getRequest(id: string): Promise<RequestDetail> {
  const row = await prisma.maintenanceRequest.findUnique({
    where: { id },
    select: requestDetailSelect,
  });
  if (row === null) {
    throw notFound('Request');
  }
  return toRequestDetail(row);
}

function ownerActor(claims: AccessTokenClaims): Actor {
  return { type: 'OWNER', userId: claims.userId };
}

// A flat's request belongs to whoever lives there now, so they see it and hear about it. With
// nobody there, or for a common area, only the Owner does.
async function placeFor(
  tx: Prisma.TransactionClient,
  { flatId, buildingId }: CreateRequestBody,
): Promise<Place> {
  if (flatId === undefined) {
    if (buildingId === undefined) {
      throw new Error('The schema lets no body through without a flat or a building');
    }
    assertTakesRequests(await lockBuildingForShare(tx, buildingId), 'Building');
    return { buildingId, flatId: null, leaseId: null };
  }
  assertTakesRequests(await lockFlatForShare(tx, flatId), 'Flat');
  const flat = await tx.flat.findUnique({
    where: { id: flatId },
    select: { floor: { select: { buildingId: true } } },
  });
  if (flat === null) {
    throw atField(notFound('Flat'), ['flatId']);
  }
  const leaseId = await lockLiveLeaseOfFlatForShare(tx, flatId);
  return { buildingId: flat.floor.buildingId, flatId, leaseId };
}

export async function createRequest(
  body: CreateRequestBody,
  claims: AccessTokenClaims,
): Promise<{ request: RequestDetail; created: boolean }> {
  const raised =
    (await findRaised(body, null)) ??
    (await raiseRequest(body, null, ownerActor(claims), (tx) => placeFor(tx, body)));
  return { request: await getRequest(raised.id), created: raised.created };
}

// Locks the request, checks that the Owner may do this now, does it, and answers with the result.
async function act(
  id: string,
  action: OwnerAction,
  work: (tx: Prisma.TransactionClient, request: LockedRequest) => Promise<unknown>,
): Promise<RequestDetail> {
  await prisma.$transaction(async (tx) => {
    const request = await lockRequest(tx, id);
    if (!ownerActions(request).includes(action)) {
      const theirs = action === 'CLOSE' && request.status === 'RESOLVED';
      throw notAllowed(
        request,
        action,
        theirs
          ? `The tenants confirm request #${request.number}, or it closes by itself after 7 days.`
          : undefined,
      );
    }
    await work(tx, request);
  });
  return getRequest(id);
}

// Vendor, visit, priority and category. Sends no email: only status changes do.
export function updateRequest(id: string, body: UpdateRequestBody): Promise<RequestDetail> {
  return act(id, 'EDIT', (tx) => tx.maintenanceRequest.update({ where: { id }, data: body }));
}

export function startRequest(
  id: string,
  body: StartBody,
  claims: AccessTokenClaims,
): Promise<RequestDetail> {
  return act(id, 'START', (tx, request) =>
    moveRequest(tx, request, 'IN_PROGRESS', ownerActor(claims), null, body),
  );
}

export function resolveRequest(
  id: string,
  note: string,
  claims: AccessTokenClaims,
): Promise<RequestDetail> {
  return act(id, 'RESOLVE', (tx, request) =>
    moveRequest(tx, request, 'RESOLVED', ownerActor(claims), note, { resolvedAt: new Date() }),
  );
}

export function rejectRequest(
  id: string,
  reason: string,
  claims: AccessTokenClaims,
): Promise<RequestDetail> {
  return act(id, 'CANCEL', (tx, request) =>
    moveRequest(tx, request, 'CANCELLED', ownerActor(claims), reason, {
      cancelledAt: new Date(),
      cancelReason: reason,
    }),
  );
}

export function closeRequest(id: string, claims: AccessTokenClaims): Promise<RequestDetail> {
  return act(id, 'CLOSE', (tx, request) =>
    moveRequest(tx, request, 'CLOSED', ownerActor(claims), null, { closedAt: new Date() }),
  );
}

export function commentAsOwner(
  id: string,
  note: string,
  claims: AccessTokenClaims,
): Promise<RequestDetail> {
  return act(id, 'COMMENT', (tx) => addComment(tx, id, ownerActor(claims), note));
}
