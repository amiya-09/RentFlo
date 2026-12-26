import type { LeaseFilters } from '@/api/leases';

// The leases list's views: the statuses, and the lists of leases that need something.
// The name is what the address holds (?view=needs-ending); the filters are what the API gets.
export const EXPIRING_DAYS = 30;

export const LEASE_VIEWS = [
  { name: 'all', label: 'All', filters: {}, empty: 'No leases yet.' },
  { name: 'draft', label: 'Drafts', filters: { status: 'DRAFT' }, empty: 'No drafts.' },
  { name: 'active', label: 'Active', filters: { status: 'ACTIVE' }, empty: 'No active leases.' },
  {
    name: 'notice',
    label: 'On notice',
    filters: { status: 'NOTICE' },
    empty: 'Nobody has given notice.',
  },
  { name: 'ended', label: 'Ended', filters: { status: 'ENDED' }, empty: 'No lease has ended yet.' },
  {
    name: 'cancelled',
    label: 'Cancelled',
    filters: { status: 'CANCELLED' },
    empty: 'No cancelled drafts.',
  },
  {
    name: 'needs-ending',
    label: 'Needs ending',
    filters: { needsEnding: true },
    empty: 'No lease is past its last day.',
  },
  {
    name: 'expiring',
    label: `Last day in ${EXPIRING_DAYS} days`,
    filters: { expiringWithinDays: EXPIRING_DAYS },
    empty: `No lease has its last day in the next ${EXPIRING_DAYS} days.`,
  },
  {
    name: 'credit',
    label: 'Credit to refund',
    filters: { creditToRefund: true },
    empty: 'No ended lease has credit to refund.',
  },
  {
    name: 'unbilled',
    label: 'Rent not billed',
    filters: { rentUnbilled: true },
    empty: "No live lease is missing last month's rent, or this month's if it's due.",
  },
  {
    name: 'renewals',
    label: 'Renewals to activate',
    filters: { renewalReady: true },
    empty: 'No renewal can be activated yet.',
  },
] as const satisfies readonly {
  name: string;
  label: string;
  filters: LeaseFilters;
  empty: string;
}[];
