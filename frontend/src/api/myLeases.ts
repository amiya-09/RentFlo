import { useQuery } from '@tanstack/react-query';
import { apiFetch, apiFile } from '@/lib/api';
import type { DepositStatus } from './statuses';

// The tenant portal's leases (ARCHITECTURE §5 "Leases", GET /me/leases…). Written by hand from the
// backend's myLeases.service.ts, as the rest of src/api/.
//
// Every key in the portal begins with 'my', so one rule can refresh or forget all of it
// (myMoney.ts), and none can be mixed up with an Owner's.

// A tenant never sees a draft or a cancelled lease.
export type MyLeaseStatus = 'ACTIVE' | 'NOTICE' | 'ENDED';

export interface MyPlace {
  flat: { number: string };
  floor: { number: number; label: string | null };
  building: { name: string };
}

export interface MyLeaseRef extends MyPlace {
  lease: { id: string; status: MyLeaseStatus };
}

export interface MyRoommate {
  name: string;
  role: 'PRIMARY' | 'CO_TENANT';
  isMe: boolean;
}

export interface MyLease extends MyPlace {
  id: string;
  status: MyLeaseStatus;
  startDate: string; // YYYY-MM-DD
  endDate: string;
  moveOutDate: string | null;
  monthlyRentPaise: number;
  depositPaise: number; // what the lease asks for
  deposit: { status: DepositStatus; balancePaise: number } | null; // null: no deposit
  creditBalancePaise: number;
  roommates: MyRoommate[]; // the primary tenant first, me included
}

export interface MyLeaseDetail extends Omit<MyLease, 'building'> {
  building: {
    name: string;
    address: {
      line1: string;
      line2: string | null;
      city: string;
      state: string;
      pincode: string;
    };
  };
  noticePeriodDays: number;
  terms: string | null;
}

// Newest first. Not paged: one person's leases are a short list.
export function useMyLeases() {
  return useQuery({
    queryKey: ['my', 'leases'],
    queryFn: async ({ signal }) =>
      (await apiFetch<{ items: MyLease[] }>('/me/leases', { signal })).items,
  });
}

export function useMyLease(id: string) {
  return useQuery({
    queryKey: ['my', 'leases', id],
    queryFn: async ({ signal }) =>
      (await apiFetch<{ lease: MyLeaseDetail }>(`/me/leases/${id}`, { signal })).lease,
  });
}

// The lease they live under now: the first that hasn't ended.
export function currentLease(leases: MyLease[]): MyLease | undefined {
  return leases.find(({ status }) => status !== 'ENDED');
}

export function fetchMyAgreement(leaseId: string): Promise<Blob> {
  return apiFile(`/me/leases/${leaseId}/agreement`);
}
