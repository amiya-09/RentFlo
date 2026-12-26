import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';

// GET /dashboard (ARCHITECTURE §5 "Dashboard"): how many things wait for the Owner. Each count is
// a list's own filter counted by the server; the screen never adds up pages of a list.

export interface DashboardCounts {
  leasesNeedingEnding: number;
  leasesExpiring: number;
  renewalsReady: number;
  rentUnbilled: number;
  leasesWithCreditToRefund: number;
  overdueInvoices: number;
  captureProblems: number;
  depositsInSettlement: number;
  unfinishedRefunds: number;
}

export interface Dashboard {
  counts: DashboardCounts;
  unbilledMonths: { month: string; leases: number }[]; // YYYY-MM, oldest first; none missing: []
}

// `expiringWithinDays` is the leases list's own number, so its count means the same as the list.
//
// gcTime 0: the answer is dropped as soon as the page is left, so coming back never shows a count
// from before what was just done, not even for the moment it takes to read it again.
export function useDashboard(expiringWithinDays: number) {
  return useQuery({
    queryKey: ['dashboard', expiringWithinDays],
    queryFn: ({ signal }) =>
      apiFetch<Dashboard>('/dashboard', { query: { expiringWithinDays }, signal }),
    gcTime: 0,
  });
}
