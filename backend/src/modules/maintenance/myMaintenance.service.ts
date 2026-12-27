import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, atField, notFound } from '../../lib/AppError.js';
import { isLiveStatus } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import { lockLeaseForShare } from '../leases/leases.locks.js';
import { myLeaseWhere } from '../leases/myLeases.service.js';
import { lockFlatForShare } from '../property/property.locks.js';
import { householdLeases, myRequestWhere } from './maintenance.household.js';
import { assertTakesRequests, findRaised, raiseRequest, type Place } from './maintenance.raise.js';
import { notAllowed, tenantActions, type TenantAction } from './maintenance.rules.js';
import type { CreateMyRequestBody, ListMyRequestsQuery } from './maintenance.schemas.js';
import { openWhere } from './maintenance.service.js';
import {
  myRequestDetailSelect,
  requestListSelect,
  toMyRequestDetail,
  toMyRequestListItem,
  type MyRequestDetail,
  type MyRequestListItem,
  type Viewer,
} from './maintenance.views.js';
import {
  addComment,
  lockRequest,
  moveRequest,
  type Actor,
  type LockedRequest,
} from './maintenance.write.js';
import { checkRaiseLimit } from './raiseRateLimit.js';

// The tenants' side of maintenance requests. The tenant comes from the token, never from the
// request, and a request that isn't their household's is a 404, as if it didn't exist.

export interface Me {
  tenantId: string;
  userId: string;
}

async function viewerOf(db: Prisma.TransactionClient, me: Me): Promise<Viewer> {
  return { ...me, household: await householdLeases(db, me.tenantId), now: new Date() };
}

export async function listMyRequests(
  me: Me,
  { limit, cursor, status, open }: ListMyRequestsQuery,
): Promise<Page<MyRequestListItem>> {
  const viewer = await viewerOf(prisma, me);
  const rows = await prisma.maintenanceRequest.findMany({
    where: {
      AND: [
        myRequestWhere(viewer.household),
        { status },
        openWhere(open),
        pageWhere(cursor, 'desc'),
      ],
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: requestListSelect,
  });
  const page = toPage(rows, limit);
  return {
    items: page.items.map((row) => toMyRequestListItem(row, viewer)),
    nextCursor: page.nextCursor,
  };
}

export async function getMyRequest(me: Me, id: string): Promise<MyRequestDetail> {
  const viewer = await viewerOf(prisma, me);
  const row = await prisma.maintenanceRequest.findFirst({
    where: { AND: [{ id }, myRequestWhere(viewer.household)] },
    select: myRequestDetailSelect,
  });
  if (row === null) {
    throw notFound('Request');
  }
  return toMyRequestDetail(row, viewer);
}

function leaseNotLive(status: string): AppError {
  return atField(
    new AppError(
      409,
      `This lease is ${status}, so it takes no new requests. Talk to your landlord.`,
      'INVALID_STATUS',
    ),
    ['leaseId'],
  );
}

// Flat → Tenant → Lease (ARCHITECTURE §1). The new row points at all three, and its foreign keys
// lock them anyway; taking them in the common order first is what can't deadlock.
async function placeFor(
  tx: Prisma.TransactionClient,
  tenantId: string,
  leaseId: string,
): Promise<Place> {
  const lease = await tx.lease.findFirst({
    where: { AND: [{ id: leaseId }, myLeaseWhere(tenantId)] },
    select: { flatId: true, flat: { select: { floor: { select: { buildingId: true } } } } },
  });
  if (lease === null) {
    throw atField(notFound('Lease'), ['leaseId']);
  }
  const { flatId } = lease;
  assertTakesRequests(await lockFlatForShare(tx, flatId), 'Flat');
  await lockTenantsForShare(tx, [tenantId]);
  const status = await lockLeaseForShare(tx, leaseId);
  if (status === null || !isLiveStatus(status)) {
    throw leaseNotLive(status ?? 'gone');
  }
  return { buildingId: lease.flat.floor.buildingId, flatId, leaseId };
}

export async function createMyRequest(
  me: Me,
  body: CreateMyRequestBody,
): Promise<{ request: MyRequestDetail; created: boolean }> {
  let raised = await findRaised(body, me.tenantId);
  if (raised === null) {
    await checkRaiseLimit(me.tenantId); // each one emails the Owner
    raised = await raiseRequest(body, me.tenantId, { type: 'TENANT', userId: me.userId }, (tx) =>
      placeFor(tx, me.tenantId, body.leaseId),
    );
  }
  return { request: await getMyRequest(me, raised.id), created: raised.created };
}

// Locks a request of this tenant's household, and refuses unless they may do `action` to it now.
// Photos (myDocuments.service.ts) go through it too.
export async function lockMyRequest(
  tx: Prisma.TransactionClient,
  me: Me,
  id: string,
  action: TenantAction,
): Promise<LockedRequest> {
  // Whose it is comes first, and never changes: a request keeps its lease, a lease its roster.
  const { household } = await viewerOf(tx, me);
  const mine = await tx.maintenanceRequest.count({
    where: { AND: [{ id }, myRequestWhere(household)] },
  });
  if (mine === 0) {
    throw notFound('Request');
  }
  const request = await lockRequest(tx, id);
  const lives = request.leaseId !== null && household.get(request.leaseId) === true;
  if (!tenantActions(request, lives, new Date()).includes(action)) {
    const tooLate = action === 'REOPEN' && request.status === 'RESOLVED';
    throw notAllowed(
      request,
      action,
      !lives
        ? 'You no longer live here, so you can only read this request.'
        : tooLate
          ? `Request #${request.number} was resolved more than 7 days ago. Raise a new one.`
          : undefined,
    );
  }
  return request;
}

async function act(
  me: Me,
  id: string,
  action: TenantAction,
  work: (tx: Prisma.TransactionClient, request: LockedRequest, actor: Actor) => Promise<unknown>,
): Promise<MyRequestDetail> {
  await prisma.$transaction(async (tx) => {
    const request = await lockMyRequest(tx, me, id, action);
    await work(tx, request, { type: 'TENANT', userId: me.userId });
  });
  return getMyRequest(me, id);
}

export function withdrawMyRequest(me: Me, id: string, reason?: string): Promise<MyRequestDetail> {
  return act(me, id, 'CANCEL', (tx, request, actor) =>
    moveRequest(tx, request, 'CANCELLED', actor, reason ?? null, {
      cancelledAt: new Date(),
      cancelReason: reason ?? null,
    }),
  );
}

export function confirmMyRequest(me: Me, id: string): Promise<MyRequestDetail> {
  return act(me, id, 'CONFIRM', (tx, request, actor) =>
    moveRequest(tx, request, 'CLOSED', actor, null, { closedAt: new Date() }),
  );
}

export function reopenMyRequest(me: Me, id: string, reason: string): Promise<MyRequestDetail> {
  return act(me, id, 'REOPEN', (tx, request, actor) =>
    moveRequest(tx, request, 'OPEN', actor, reason, {
      resolvedAt: null,
      reopenCount: { increment: 1 },
    }),
  );
}

export function commentOnMyRequest(me: Me, id: string, note: string): Promise<MyRequestDetail> {
  return act(me, id, 'COMMENT', (tx, _request, actor) => addComment(tx, id, actor, note));
}
