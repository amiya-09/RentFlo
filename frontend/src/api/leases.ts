import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { usePagedList, type Warning } from './common';
import type { InvoiceListItem, InvoiceSummary, InvoiceType } from './invoices';
import { forgetMoney } from './money';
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
  unbilledMonths?: string[]; // YYYY-MM; only in a list asked for with rentUnbilled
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
  rentUnbilled?: true; // live, with rent the monthly job should have billed and didn't
  renewalReady?: true; // a renewal draft that can be activated today
}

const LEASES_KEY = ['leases'] as const;
export const leaseKey = (id: string) => [...LEASES_KEY, 'one', id] as const;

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
// - it worked: every money answer not on screen is forgotten (ending a lease bills and
//   credits), the answer replaces the cached lease, and everything else about leases is only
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
      forgetMoney(queryClient);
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

// ── Activate, notice, renew (piece 45) ──

// What ending a lease's rent on a given day writes, before it's written: the preview of
// ending it, and of activating the renewal that ends it.
export interface MoveOutPreview {
  creditNotes: {
    invoiceId: string;
    number: string; // of the invoice being credited
    month: string; // YYYY-MM
    amountPaise: number;
    alreadyCreditedPaise: number;
    reason: string;
  }[];
  newInvoices: { type: InvoiceType; month: string; description: string; amountPaise: number }[];
  depositInvoiceToClose: { id: string; number: string; unpaidPaise: number } | null;
}

// The same, once written.
export interface MoveOutDocuments {
  creditNotes: {
    id: string;
    number: string;
    invoiceId: string;
    amountPaise: number;
    reason: string;
  }[];
  invoices: { id: string; type: InvoiceType; month: string; amountPaise: number }[];
  closedInvoice: { id: string; number: string; unpaidPaise: number } | null;
}

// How the old lease's deposit covers the renewal's. All zero but `required` and `billed` for a
// lease that renews nothing.
export interface DepositSplit {
  carriedOverPaise: number;
  requiredPaise: number;
  intoDepositPaise: number;
  billedPaise: number;
  toCreditPaise: number;
}

export interface ActivatePreview {
  previousLease: ({ id: string; lastDay: string } & MoveOutPreview) | null; // a renewal only
  deposit: DepositSplit;
  credit: { carriedOverPaise: number };
  rent: { month: string; amountPaise: number } | null; // this month's, billed by activating
  warnings: Warning[];
}

export type InviteResult =
  'SENT' | 'NOT_SENT' | 'ALREADY_INVITED' | 'HAS_ACCOUNT' | 'LOGIN_DISABLED';

export interface ActivatedLease extends SavedLease {
  invites: { tenantId: string; name: string; result: InviteResult }[]; // primary first
  previousLease: { id: string; moveOut: MoveOutDocuments } | null;
  transfer: {
    deposit: DepositSplit;
    credit: { carriedOverPaise: number };
    topUpInvoice: { id: string; number: string; amountPaise: number } | null;
  } | null;
}

// `gcTime: 0`: a preview is forgotten as soon as its page closes, so the next visit never
// starts from an old one.
export function useActivatePreview(id: string) {
  return useQuery({
    queryKey: [...LEASES_KEY, 'activate-preview', id],
    queryFn: ({ signal }) =>
      apiFetch<ActivatePreview>(`/leases/${id}/activate-preview`, { signal }),
    gcTime: 0,
  });
}

export function useActivateLease(id: string) {
  return useLeaseWrite(() =>
    apiFetch<ActivatedLease>(`/leases/${id}/activate`, { method: 'POST' }),
  );
}

export function useRecordNotice(id: string) {
  return useLeaseWrite((body: { moveOutDate: string }) =>
    apiFetch<SavedLease>(`/leases/${id}/notice`, { method: 'POST', body }),
  );
}

export function useWithdrawNotice(id: string) {
  return useLeaseWrite(() =>
    apiFetch<SavedLease>(`/leases/${id}/withdraw-notice`, { method: 'POST' }),
  );
}

// Answers with the new draft, not with the lease that was renewed.
export function useRenewLease(id: string) {
  return useLeaseWrite(() => apiFetch<SavedLease>(`/leases/${id}/renew`, { method: 'POST' }));
}

// ── End, back out, change the deposit (piece 46) ──

export interface EndPreview extends MoveOutPreview {
  deposit: { status: DepositStatus; balancePaise: number; requiredPaise: number } | null;
  creditBalancePaise: number; // before the credit notes above
  warnings: Warning[];
}

export interface BackOutPreview extends EndPreview {
  lastDay: string; // the day before the first day
}

// What ending or backing out answers with.
export interface EndedLease extends SavedLease {
  moveOut: MoveOutDocuments & { sweptPaise: number }; // leftover credit moved into the deposit
}

export interface DepositChange {
  fromPaise: number;
  toPaise: number;
  heldPaise: number; // in the deposit when it was changed
  stoppedInvoice: {
    id: string;
    number: string;
    status: 'VOID' | 'CLOSED';
    paidPaise: number;
    unpaidPaise: number;
  } | null;
  newInvoice: { id: string; number: string; amountPaise: number } | null;
  releasedPaise: number; // moved from the deposit to the lease's credit
  creditApplied: { invoiceId: string; number: string; paymentId: string; amountPaise: number }[];
}

// What ending on `lastDay` would write; null: no day chosen yet, so nothing is asked. The day
// is in the key, so one day's preview is never shown for another.
export function useEndPreview(id: string, lastDay: string | null) {
  return useQuery({
    queryKey: [...LEASES_KEY, 'end-preview', id, lastDay],
    queryFn: ({ signal }) =>
      apiFetch<EndPreview>(`/leases/${id}/end-preview`, {
        query: { moveOutDate: lastDay },
        signal,
      }),
    enabled: lastDay !== null,
    gcTime: 0,
  });
}

export function useEndLease(id: string) {
  return useLeaseWrite((body: { moveOutDate: string; note?: string }) =>
    apiFetch<EndedLease>(`/leases/${id}/end`, { method: 'POST', body }),
  );
}

export function useBackOutPreview(id: string) {
  return useQuery({
    queryKey: [...LEASES_KEY, 'back-out-preview', id],
    queryFn: ({ signal }) => apiFetch<BackOutPreview>(`/leases/${id}/back-out-preview`, { signal }),
    gcTime: 0,
  });
}

export function useBackOutLease(id: string) {
  return useLeaseWrite((body: { note?: string }) =>
    apiFetch<EndedLease>(`/leases/${id}/back-out`, { method: 'POST', body }),
  );
}

export function useChangeDeposit(id: string) {
  return useLeaseWrite((body: { depositPaise: number; reason: string }) =>
    apiFetch<{ lease: LeaseDetail; depositChange: DepositChange }>(`/leases/${id}/deposit-amount`, {
      method: 'POST',
      body,
    }),
  );
}
