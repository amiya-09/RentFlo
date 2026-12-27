import type { Prisma } from '../../../generated/prisma/client.js';
import { LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';

export interface TenantRow {
  name: string;
  email: string;
  phone: string | null;
  // The lease they're on now; null when they have none. A tenant on two has two rows.
  lease: {
    building: string;
    flat: string;
    isPrimary: boolean;
    startDate: Date;
    endDate: Date;
    moveOutDate: Date | null;
    // On the primary tenant's row only: a roommate's row repeating them would count them twice.
    monthlyRentPaise: number | null;
    owedPaise: number | null; // every unpaid invoice of the lease, the deposit's too
  } | null;
}

// By name, as people look things up in a list.
export async function readTenantRows(db: Prisma.TransactionClient): Promise<TenantRow[]> {
  const tenants = await db.tenant.findMany({
    where: { archivedAt: null },
    orderBy: [{ user: { name: 'asc' } }, { id: 'asc' }],
    select: {
      user: { select: { name: true, email: true, phone: true } },
      leaseMemberships: {
        where: { lease: { status: { in: [...LIVE_LEASE_STATUSES] } } },
        orderBy: { leaseId: 'asc' },
        select: {
          role: true,
          lease: {
            select: {
              startDate: true,
              endDate: true,
              moveOutDate: true,
              monthlyRentPaise: true,
              flat: {
                select: {
                  number: true,
                  floor: { select: { building: { select: { name: true } } } },
                },
              },
              invoices: {
                where: { status: { in: [...UNPAID_INVOICE_STATUSES] } },
                select: { totalPaise: true, paidPaise: true },
              },
            },
          },
        },
      },
    },
  });
  return tenants.flatMap(({ user, leaseMemberships: leases }): TenantRow[] => {
    if (leases.length === 0) {
      return [{ ...user, lease: null }];
    }
    return leases.map(({ role, lease }) => {
      const isPrimary = role === 'PRIMARY';
      const owed = lease.invoices.reduce((sum, row) => sum + row.totalPaise - row.paidPaise, 0);
      return {
        ...user,
        lease: {
          building: lease.flat.floor.building.name,
          flat: lease.flat.number,
          isPrimary,
          startDate: lease.startDate,
          endDate: lease.endDate,
          moveOutDate: lease.moveOutDate,
          monthlyRentPaise: isPrimary ? lease.monthlyRentPaise : null,
          owedPaise: isPrimary ? owed : null,
        },
      };
    });
  });
}
