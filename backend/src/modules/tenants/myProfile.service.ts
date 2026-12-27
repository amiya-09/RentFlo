import type { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import type { UpdateMyProfileBody } from './tenants.schemas.js';

// The tenant's own details in the portal (/me/profile). They keep their phone and emergency
// contact up to date themselves; their name and email are on the lease and the login, so those
// go through the Owner. `tenantId` always comes from the access token (requireActiveTenant).

export interface MyProfile {
  name: string;
  email: string;
  phone: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
}

// Only these columns are read, so the Owner's private notes can't be sent by accident.
const profileSelect = {
  emergencyContactName: true,
  emergencyContactPhone: true,
  user: { select: { name: true, email: true, phone: true } },
} satisfies Prisma.TenantSelect;

export async function getMyProfile(tenantId: string): Promise<MyProfile> {
  const { user, ...contact } = await prisma.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: profileSelect,
  });
  return { ...user, ...contact };
}

// Not audited, like the Owner's edits of the same fields (SPEC rule 8).
export async function updateMyProfile(
  tenantId: string,
  { phone, ...contact }: UpdateMyProfileBody,
): Promise<MyProfile> {
  await prisma.$transaction(async (tx) => {
    const locked = await lockTenantById(tx, tenantId); // queues with the Owner's edit
    if (locked === null) {
      throw new Error(`No tenant ${tenantId}`); // requireActiveTenant has just found it
    }
    await tx.user.update({ where: { id: locked.userId }, data: { phone } });
    await tx.tenant.update({ where: { id: tenantId }, data: contact });
  });
  return getMyProfile(tenantId);
}
