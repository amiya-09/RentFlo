import type { Prisma } from '../../../generated/prisma/client.js';
import type { ActorType, MaintenanceStatus } from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { queueMaintenanceUpdate } from '../notifications/notifications.queue.js';
import type { RequestState } from './maintenance.rules.js';

// What every change to a request shares: the row lock, the timeline entry and the email.

export interface Actor {
  type: ActorType;
  userId: string | null; // null: SYSTEM
}

export interface LockedRequest extends RequestState {
  id: string;
  leaseId: string | null;
}

// Every change takes this lock first and then checks the status, so of two people acting at once
// the second sees what the first did. FOR NO KEY UPDATE, not FOR UPDATE: a building being deleted
// checks its foreign keys against this row while it holds the Building, and would deadlock with a
// change that waits for that Building.
export async function lockRequest(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<LockedRequest> {
  const rows = await tx.$queryRaw<LockedRequest[]>`
    SELECT id, number, status, "resolvedAt", "raisedByTenantId", "leaseId"
    FROM "MaintenanceRequest" WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  const row = rows[0];
  if (row === undefined) {
    throw notFound('Request');
  }
  return row;
}

type StatusChange = Omit<Prisma.MaintenanceRequestUncheckedUpdateInput, 'status'>;

// Moves a locked request to `to`, writes the timeline and tells the other side.
export async function moveRequest(
  tx: Prisma.TransactionClient,
  request: LockedRequest,
  to: MaintenanceStatus,
  actor: Actor,
  note: string | null,
  change: StatusChange = {},
): Promise<void> {
  await tx.maintenanceRequest.update({
    where: { id: request.id },
    data: { ...change, status: to },
  });
  await recordMove(tx, request, request.status, to, actor, note);
}

export async function recordMove(
  tx: Prisma.TransactionClient,
  request: { id: string; leaseId: string | null },
  from: MaintenanceStatus | null,
  to: MaintenanceStatus,
  actor: Actor,
  note: string | null,
): Promise<void> {
  const event = await tx.maintenanceEvent.create({
    data: {
      requestId: request.id,
      kind: 'STATUS_CHANGE',
      fromStatus: from,
      toStatus: to,
      note,
      actorType: actor.type,
      actorUserId: actor.userId,
    },
    select: { id: true },
  });
  await queueMaintenanceUpdate(tx, event.id, request.leaseId, actor.type);
}

export async function addComment(
  tx: Prisma.TransactionClient,
  requestId: string,
  actor: Actor,
  note: string,
): Promise<void> {
  await tx.maintenanceEvent.create({
    data: { requestId, kind: 'COMMENT', note, actorType: actor.type, actorUserId: actor.userId },
  });
  // So the list and "last changed" move; a comment sends no email.
  await tx.maintenanceRequest.update({ where: { id: requestId }, data: { updatedAt: new Date() } });
}
