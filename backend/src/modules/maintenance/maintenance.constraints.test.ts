import { beforeEach, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { portalWorld, type PortalWorld } from '../../test/portalHelpers.js';

// What the database itself refuses in group F's tables (ARCHITECTURE §2.5), with direct inserts.

let world: PortalWorld;
let place: { buildingId: string; flatId: string };
beforeEach(async () => {
  world = await portalWorld();
  const lease = await prisma.lease.findUniqueOrThrow({
    where: { id: world.home },
    select: { flatId: true, flat: { select: { floor: { select: { buildingId: true } } } } },
  });
  place = { buildingId: lease.flat.floor.buildingId, flatId: lease.flatId };
});

type RequestData = Partial<Prisma.MaintenanceRequestUncheckedCreateInput>;
const addRequest = (data: RequestData = {}) =>
  prisma.maintenanceRequest.create({
    data: { ...place, title: 'Tap', description: 'Drips', category: 'PLUMBING', ...data },
  });

it('each status has its time, and only its own', async () => {
  const at = new Date();
  await addRequest();
  await addRequest({ status: 'RESOLVED', resolvedAt: at });
  await addRequest({ status: 'CLOSED', resolvedAt: at, closedAt: at });
  await addRequest({ status: 'CANCELLED', cancelledAt: at, cancelReason: 'No' });
  for (const bad of [
    { resolvedAt: at },
    { status: 'RESOLVED' },
    { status: 'CLOSED', resolvedAt: at },
    { status: 'CLOSED', closedAt: at },
    { status: 'RESOLVED', resolvedAt: at, closedAt: at },
    { status: 'CANCELLED' },
    { cancelledAt: at },
    { cancelReason: 'No' },
    { reopenCount: -1 },
  ] satisfies RequestData[]) {
    await expect(addRequest(bad)).rejects.toThrow('MaintenanceRequest_state');
  }
});

it("a household's request has a flat, and a tenant's has a household", async () => {
  await addRequest({ leaseId: world.home, raisedByTenantId: world.priya });
  await expect(addRequest({ raisedByTenantId: world.priya })).rejects.toThrow(
    'MaintenanceRequest_household',
  );
  await expect(addRequest({ leaseId: world.home, flatId: null })).rejects.toThrow(
    'MaintenanceRequest_household',
  );
});

it('a comment has words and moves nothing; only SYSTEM is nobody', async () => {
  const { id: requestId } = await addRequest();
  const { id: actorUserId } = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  const add = (data: Omit<Prisma.MaintenanceEventUncheckedCreateInput, 'requestId'>) =>
    prisma.maintenanceEvent.create({ data: { requestId, ...data } });
  const owner = { actorType: 'OWNER', actorUserId } as const;
  await add({ kind: 'COMMENT', note: 'Hello', ...owner });
  await add({ kind: 'STATUS_CHANGE', toStatus: 'OPEN', ...owner });
  await add({ kind: 'STATUS_CHANGE', toStatus: 'CLOSED', actorType: 'SYSTEM' });
  for (const bad of [
    { kind: 'COMMENT', ...owner },
    { kind: 'COMMENT', note: 'Hello', toStatus: 'OPEN', ...owner },
    { kind: 'STATUS_CHANGE', ...owner },
    { kind: 'STATUS_CHANGE', toStatus: 'OPEN', actorType: 'OWNER' },
    { kind: 'STATUS_CHANGE', toStatus: 'OPEN', actorType: 'SYSTEM', actorUserId },
  ] as const) {
    await expect(add(bad)).rejects.toThrow('MaintenanceEvent_kind');
  }
});

it("an expense is voided with a reason, and a flat's names its building", async () => {
  const add = (data: Partial<Prisma.ExpenseUncheckedCreateInput>) =>
    prisma.expense.create({
      data: {
        category: 'REPAIRS',
        amountPaise: 100,
        incurredOn: new Date('2026-12-01'),
        description: 'Washer',
        paymentMethod: 'CASH',
        ...data,
      },
    });
  await add({});
  await add({ ...place, voidedAt: new Date(), voidReason: 'Twice' });
  await expect(add({ voidedAt: new Date() })).rejects.toThrow('Expense_void');
  await expect(add({ voidReason: 'Twice' })).rejects.toThrow('Expense_void');
  await expect(add({ flatId: place.flatId })).rejects.toThrow('Expense_place');
});
