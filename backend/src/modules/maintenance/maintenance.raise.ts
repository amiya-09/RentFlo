import type { Prisma } from '../../../generated/prisma/client.js';
import { atField, notFound, validationFailed, type AppError } from '../../lib/AppError.js';
import { archivedError } from '../../lib/archivalErrors.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { recordMove, type Actor } from './maintenance.write.js';

// Raising a request, by the Owner or a tenant. The callers decide where it belongs (`place`),
// under their locks; this writes it once, however often the form is sent.

export interface NewRequest {
  requestId: string;
  title: string;
  description: string;
  category: Prisma.MaintenanceRequestUncheckedCreateInput['category'];
  priority: Prisma.MaintenanceRequestUncheckedCreateInput['priority'];
}

export interface Place {
  buildingId: string;
  flatId: string | null;
  leaseId: string | null;
}

function requestIdUsed(): AppError {
  return validationFailed([
    {
      path: ['requestId'],
      message: 'This form was already sent for something else. Reload it and try again.',
    },
  ]);
}

export interface Raised {
  id: string;
  created: boolean; // false: this requestId raised it before
}

// The request this requestId already raised, or null. Somebody else's id, or the same id for
// something else, is refused: never answered with a request that isn't the one being sent.
export async function findRaised(
  body: NewRequest,
  raisedByTenantId: string | null,
): Promise<Raised | null> {
  const stored = await prisma.maintenanceRequest.findUnique({
    where: { requestId: body.requestId },
    select: { id: true, raisedByTenantId: true, title: true, description: true },
  });
  if (stored === null) {
    return null;
  }
  if (
    stored.raisedByTenantId !== raisedByTenantId ||
    stored.title !== body.title ||
    stored.description !== body.description
  ) {
    throw requestIdUsed();
  }
  return { id: stored.id, created: false };
}

export async function raiseRequest(
  body: NewRequest,
  raisedByTenantId: string | null,
  actor: Actor,
  place: (tx: Prisma.TransactionClient) => Promise<Place>,
): Promise<Raised> {
  const { requestId, title, description, category, priority } = body;
  try {
    return await prisma.$transaction(async (tx) => {
      const where = await place(tx);
      const request = await tx.maintenanceRequest.create({
        data: { ...where, requestId, title, description, category, priority, raisedByTenantId },
        select: { id: true, leaseId: true },
      });
      await recordMove(tx, request, null, 'OPEN', actor, null);
      return { id: request.id, created: true };
    });
  } catch (err) {
    // Two tries at the same moment: the unique index let one of them through.
    if (uniqueViolationIndex(err) === 'MaintenanceRequest_requestId_key') {
      const raised = await findRaised(body, raisedByTenantId);
      if (raised !== null) {
        return raised;
      }
    }
    throw err;
  }
}

// An archived flat or building takes no new requests. Locked FOR SHARE by the caller, so an
// archive either came first, and is seen here, or waits for us.
export function assertTakesRequests(
  locked: { archivedAt: Date | null } | null,
  what: 'Flat' | 'Building',
): void {
  const path = [`${what.toLowerCase()}Id`];
  if (locked === null) {
    throw atField(notFound(what), path);
  }
  if (locked.archivedAt !== null) {
    throw atField(archivedError(what.toLowerCase()), path);
  }
}
