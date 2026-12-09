import { describe, expect, it } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';

// Lease rules the database itself enforces with raw-SQL indexes (ARCHITECTURE §2.5), checked
// with direct inserts so they hold even if a service check is ever missed.

describe('Lease_one_renewal_per_lease', () => {
  it('allows one renewal per lease that is not CANCELLED, and any number of cancelled ones', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const sourceId = await addLeaseWithRoster(flatId!, 'ACTIVE', []);
    const renewal = (status: LeaseStatus) =>
      addLeaseWithRoster(flatId!, status, [], {
        previousLeaseId: sourceId,
        startDate: '2026-12-01',
        endDate: '2027-10-31',
      });

    const firstId = await renewal('DRAFT');

    // A second renewal that isn't cancelled is refused by the index.
    const err: unknown = await renewal('DRAFT').catch((e: unknown) => e);
    expect(uniqueViolationIndex(err)).toBe('Lease_one_renewal_per_lease');

    // Cancelled renewals don't count: one beside the live draft, then the draft itself.
    await renewal('CANCELLED');
    await prisma.lease.update({
      where: { id: firstId },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    const secondId = await renewal('DRAFT');

    const renewals = await prisma.lease.findMany({
      where: { previousLeaseId: sourceId },
      select: { id: true, status: true },
    });
    expect(renewals.filter((r) => r.status === 'CANCELLED')).toHaveLength(2);
    expect(renewals.filter((r) => r.status !== 'CANCELLED')).toEqual([
      { id: secondId, status: 'DRAFT' },
    ]);
  });
});
