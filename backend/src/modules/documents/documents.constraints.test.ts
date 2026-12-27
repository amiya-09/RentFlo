import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { DocumentCategory } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { raiseAs } from '../../test/maintenanceHelpers.js';
import { portalWorld, type PortalWorld } from '../../test/portalHelpers.js';
import { PARENT_FIELDS, placeProblems, type ParentField } from './documents.rules.js';

// What the database itself refuses about documents (ARCHITECTURE §2.5), with direct inserts.

let world: PortalWorld;
let uploadedByUserId: string;
let ids: Record<ParentField, string>;
beforeEach(async () => {
  world = await portalWorld();
  uploadedByUserId = (await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } })).id;
  const { id: buildingId } = await prisma.building.findFirstOrThrow();
  const expense = await prisma.expense.create({
    data: {
      category: 'REPAIRS',
      amountPaise: 1,
      incurredOn: new Date('2026-01-01'),
      description: 'x',
      paymentMethod: 'CASH',
    },
  });
  ids = {
    buildingId,
    flatId: world.f103,
    tenantId: world.priya,
    leaseId: world.home,
    maintenanceRequestId: (await raiseAs(world.priya, world.home)).id,
    expenseId: expense.id,
  };
});

type DocumentData = Partial<Prisma.DocumentUncheckedCreateInput>;
const add = (data: DocumentData) =>
  prisma.document.create({
    data: {
      cloudinaryPublicId: randomUUID(),
      resourceType: 'IMAGE',
      originalFilename: 'x.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1000,
      category: 'OTHER',
      uploadedByUserId,
      ...data,
    },
  });

it('the size and the type', async () => {
  await add({ leaseId: world.home, sizeBytes: 10_485_760 });
  for (const bad of [
    { sizeBytes: 0 },
    { sizeBytes: 10_485_761 },
    { mimeType: 'image/svg+xml' },
    { mimeType: 'text/html' },
  ]) {
    await expect(add({ leaseId: world.home, ...bad })).rejects.toThrow('Document_file');
  }
});

it('says the same as the code about which paper belongs where, and who may see it', async () => {
  for (const category of Object.values(DocumentCategory)) {
    for (const field of PARENT_FIELDS) {
      for (const visibleToTenant of [false, true]) {
        const allowed = placeProblems(category, field, visibleToTenant).length === 0;
        const accepted = await add({ category, visibleToTenant, [field]: ids[field] }).then(
          () => true,
          (err: Error) => {
            expect(err.message).toMatch(/Document_(category|visible)/);
            return false;
          },
        );
        expect([category, field, visibleToTenant, accepted]).toEqual([
          category,
          field,
          visibleToTenant,
          allowed,
        ]);
      }
    }
  }
});

it('a photo is never a PDF', async () => {
  const { maintenanceRequestId } = ids;
  const pdf = { maintenanceRequestId, mimeType: 'application/pdf' };
  await add(pdf);
  await expect(add({ ...pdf, category: 'MAINTENANCE_PHOTO' })).rejects.toThrow('Document_category');
});

it('one agreement per lease, and it keeps its lease', async () => {
  const data = { leaseId: world.home, content: {}, atActivation: true };
  await prisma.leaseAgreement.create({ data });
  await expect(prisma.leaseAgreement.create({ data })).rejects.toMatchObject({ code: 'P2002' });
  await prisma.leaseTenant.deleteMany({ where: { leaseId: world.home } });
  await prisma.maintenanceEvent.deleteMany();
  await prisma.maintenanceRequest.deleteMany();
  await expect(prisma.lease.delete({ where: { id: world.home } })).rejects.toThrow(
    'LeaseAgreement_leaseId_fkey',
  );
});
