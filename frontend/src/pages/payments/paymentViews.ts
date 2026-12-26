import type { PaymentFilters } from '@/api/payments';

// The payments list's views. The name is what the address holds (?view=problems); the filters are
// what the API gets. "Money received" leaves out what the deposit and credit paid: that money had
// arrived before, and counting it again would count it twice.
export const PAYMENT_VIEWS = [
  {
    name: 'received',
    label: 'Money received',
    filters: { status: 'SUCCEEDED', internal: false },
    empty: 'No money received.',
  },
  {
    name: 'progress',
    label: 'Being paid online',
    filters: { status: 'PENDING' },
    empty: 'Nobody is paying online right now.',
  },
  {
    name: 'problems',
    label: 'Needs you',
    filters: { captureProblem: true },
    empty: 'No payment needs you.',
  },
  {
    name: 'late',
    label: 'Came late',
    filters: { lateCapture: true },
    empty: 'No online payment came late.',
  },
  {
    name: 'entries',
    label: 'From deposits and credit',
    filters: { internal: true },
    empty: 'Nothing was paid from a deposit or credit.',
  },
  {
    name: 'all',
    label: 'Everything',
    filters: {},
    empty: 'No payments yet. Record one from its invoice.',
  },
] as const satisfies readonly {
  name: string;
  label: string;
  filters: PaymentFilters;
  empty: string;
}[];
