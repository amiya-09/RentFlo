import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, atField, type ErrorDetail } from '../../lib/AppError.js';
import { rosterOrder, type LeaseMember } from './leases.views.js';

// "An archived tenant owes nothing" (SPEC rule 6) must stay true after the archive, not
// only at the moment of archiving. So money may not be added to a lease while any member is
// archived: a CHARGE invoice now (piece 20), a payment reversal in piece 25. The Owner
// unarchives the tenant first (Phase 4 Q5: the existing ARCHIVED code, naming them).
//
// In practice only an ENDED lease can have an archived member (archive refuses open
// leases), but the check runs for every status.
//
// Call it while holding the Lease FOR UPDATE (ARCHITECTURE §1 Lock order, money rows). It's
// a plain read, and that's enough: Prisma's transactions run at READ COMMITTED, where each
// statement sees everything committed before it starts. Tenant archive holds this lease
// FOR SHARE from before its guard until its commit, so either the archive committed before
// we got the Lease lock (this read sees archivedAt), or it starts after and its guard sees
// our invoice. In its own module so the race test can pause right after it (vi.mock).

// "A", "A and B", "A, B and C"
function joinNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}

// `path` points the error at a request field (POST /invoices: ['leaseId']).
export async function assertNoArchivedMember(
  tx: Prisma.TransactionClient,
  leaseId: string,
  path?: ErrorDetail['path'],
): Promise<void> {
  const archived = await tx.leaseTenant.findMany({
    where: { leaseId, tenant: { archivedAt: { not: null } } },
    select: { role: true, tenant: { select: { id: true, user: { select: { name: true } } } } },
  });
  if (archived.length === 0) {
    return;
  }
  const names = archived
    .map((m): LeaseMember => ({ id: m.tenant.id, name: m.tenant.user.name, role: m.role }))
    .sort(rosterOrder)
    .map((m) => m.name);
  const verb = names.length === 1 ? 'is' : 'are';
  const err = new AppError(
    409,
    `${joinNames(names)} ${verb} archived. Unarchive them before adding money to this lease.`,
    'ARCHIVED',
  );
  throw path === undefined ? err : atField(err, path);
}
