import type { LeaseStatus } from './statuses';

// A lease as the API shows it in lists (the backend's LeaseView): on a flat's page, on a
// tenant's page and, from piece 44, in GET /leases.

export type LeaseRole = 'PRIMARY' | 'CO_TENANT';

export interface LeaseMember {
  id: string; // the tenant's id
  name: string;
  role: LeaseRole;
}

export interface Lease {
  id: string;
  status: LeaseStatus;
  startDate: string; // YYYY-MM-DD, like every day below
  endDate: string;
  moveOutDate: string | null; // the last day, once notice is given or the lease has ended
  monthlyRentPaise: number;
  depositPaise: number;
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  tenants: LeaseMember[]; // primary first, then by name
  memberCount: number;
  creditBalancePaise: number;
  previousLeaseId: string | null; // set on a renewal
  createdAt: string;
}
