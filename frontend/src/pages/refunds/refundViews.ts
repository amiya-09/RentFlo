import type { RefundFilters } from '@/api/refunds';

// The refunds list's views: the name is what the address holds (?view=unfinished).
export const REFUND_VIEWS = [
  {
    name: 'unfinished',
    label: 'Not finished',
    filters: { unfinished: true },
    empty: 'No refund is waiting for Razorpay.',
  },
  {
    name: 'finished',
    label: 'Finished',
    filters: { unfinished: false },
    empty: 'No refund through Razorpay has finished yet.',
  },
  {
    name: 'all',
    label: 'Everything',
    filters: {},
    empty: 'No refund has gone through Razorpay yet.',
  },
] as const satisfies readonly {
  name: string;
  label: string;
  filters: RefundFilters;
  empty: string;
}[];
