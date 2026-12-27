import { EmailTakenError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';

// The list hides archived tenants, so "already exists" alone would leave the Owner
// wondering where. A read after the failed write (outside the rolled-back transaction):
// if the email belongs to an archived tenant, say so and point to unarchive, the way back.
export async function emailTakenError(email: string): Promise<EmailTakenError> {
  const holder = await prisma.user.findUnique({
    where: { email },
    select: { tenant: { select: { id: true, archivedAt: true } } },
  });
  const tenant = holder?.tenant ?? null; // the Owner has no tenant row
  return new EmailTakenError(
    tenant === null ? null : { id: tenant.id, archived: tenant.archivedAt !== null },
  );
}
