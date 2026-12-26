import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { usePagedList, type Warning } from './common';
import type { InvoiceListItem, InvoiceSummary } from './invoices';
import type { PaymentListItem } from './payments';
import type { AccountStatus, DepositStatus, LeaseStatus } from './statuses';

// Leases (ARCHITECTURE §5 "Leases"). Owner only. `Lease` is a lease in a list: GET /leases,
// a flat's page, a tenant's page. `LeaseDetail` is GET /leases/:id.

export type LeaseRole = 'PRIMARY' | 'CO_TENANT';

export const ROLE_LABEL: Record<LeaseRole, string> = {
  PRIMARY: 'Primary tenant',
  CO_TENANT: 'Co-tenant',
};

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

// What the Owner can do to a lease now, decided by the server (status and dates), so a screen
// shows a button only when its name is listed.
export type LeaseAction =
  | 'UPDATE'
  | 'REPLACE_TENANTS'
  | 'CANCEL'
  | 'ACTIVATE'
  | 'RECORD_NOTICE'
  | 'WITHDRAW_NOTICE'
  | 'END'
  | 'BACK_OUT'
  | 'RENEW'
  | 'CHANGE_DEPOSIT'
  | 'RAISE_CHARGE'
  | 'GENERATE_RENT'
  | 'REFUND_CREDIT';

export type LeaseEndReason = 'MOVED_OUT' | 'RENEWED' | 'BACKED_OUT';

export interface LeaseDetailMember extends LeaseMember {
  email: string;
  phone: string | null;
  accountStatus: AccountStatus;
  archived: boolean;
}

export interface LeaseDetail extends Omit<Lease, 'tenants'> {
  tenants: LeaseDetailMember[];
  noticePeriodDays: number;
  terms: string | null;
  endReason: LeaseEndReason | null;
  endNote: string | null;
  activatedAt: string | null;
  endedAt: string | null;
  cancelledAt: string | null;
  updatedAt: string;
  previousLease: {
    id: string;
    status: LeaseStatus;
    startDate: string;
    moveOutDate: string | null;
    endReason: LeaseEndReason | null;
  } | null;
  renewedBy: { id: string; status: LeaseStatus; startDate: string } | null; // not cancelled
  activatableFrom: string | null; // a renewal draft only: the first day it can be activated
  deposit: {
    id: string;
    status: DepositStatus;
    balancePaise: number; // held now
    requiredPaise: number;
    invoiceId: string | null;
  } | null; // null until activation, and for a lease with no deposit
  allowedActions: LeaseAction[];
  invoices: InvoiceListItem[]; // the latest 12, newest first
  invoiceSummary: InvoiceSummary;
  payments: PaymentListItem[]; // the latest 12, newest first
}

// The terms the Owner types on a draft.
type LeaseTerms = Pick<
  LeaseDetail,
  'startDate' | 'endDate' | 'monthlyRentPaise' | 'depositPaise' | 'noticePeriodDays' | 'terms'
>;

export interface Roster {
  primaryTenantId: string;
  coTenantIds: string[];
}

export type NewLease = Roster & { flatId: string } & Omit<LeaseTerms, 'terms'> & { terms?: string };

// PATCH /leases/:id (a draft only): terms null clears it.
export type LeaseChanges = Partial<LeaseTerms>;

export interface SavedLease {
  lease: LeaseDetail;
  warnings: Warning[];
}

// GET /leases' filters. Left out: not filtered.
export interface LeaseFilters {
  status?: LeaseStatus;
  needsEnding?: true; // the notice's last day has passed, and nobody ended the lease
  expiringWithinDays?: number; // live, with its last day in the next N days
  creditToRefund?: true; // ended, with credit nothing will use
}

const LEASES_KEY = ['leases'] as const;
const leaseKey = (id: string) => [...LEASES_KEY, 'one', id] as const;

export function useLeases(filters: LeaseFilters) {
  return usePagedList<Lease>([...LEASES_KEY, 'list'], '/leases', { ...filters });
}

export function useLease(id: string) {
  return useQuery({
    queryKey: leaseKey(id),
    queryFn: async ({ signal }) =>
      (await apiFetch<{ lease: LeaseDetail }>(`/leases/${id}`, { signal })).lease,
  });
}

// A write to one lease. Every one answers with the whole lease as it now is, so:
// - it worked: the answer replaces the cached lease, and everything else about leases is only
//   marked out of date (`refetchType: 'none'`), to be read when next shown. Not fetched now:
//   the "End lease" page would ask for its preview again, of a lease that has just ended,
//   and flash the refusal before the page leaves;
// - it was refused: what's on screen is read again, since a 409 often means it was out of date.
// `T extends { lease: LeaseDetail }`: any answer, as long as it has the lease in it.
function useLeaseWrite<TInput, T extends { lease: LeaseDetail }>(
  write: (input: TInput) => Promise<T>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: ({ lease }) => {
      queryClient.setQueryData(leaseKey(lease.id), lease);
      return queryClient.invalidateQueries({ queryKey: LEASES_KEY, refetchType: 'none' });
    },
    onError: () => queryClient.invalidateQueries({ queryKey: LEASES_KEY }),
  });
}

export function useCreateLease() {
  return useLeaseWrite((body: NewLease) =>
    apiFetch<SavedLease>('/leases', { method: 'POST', body }),
  );
}

export function useUpdateLease(id: string) {
  return useLeaseWrite((body: LeaseChanges) =>
    apiFetch<SavedLease>(`/leases/${id}`, { method: 'PATCH', body }),
  );
}

export function useReplaceLeaseTenants(id: string) {
  return useLeaseWrite((body: Roster) =>
    apiFetch<SavedLease>(`/leases/${id}/tenants`, { method: 'PUT', body }),
  );
}

export function useCancelLease(id: string) {
  return useLeaseWrite(() =>
    apiFetch<{ lease: LeaseDetail }>(`/leases/${id}/cancel`, { method: 'POST' }),
  );
}
