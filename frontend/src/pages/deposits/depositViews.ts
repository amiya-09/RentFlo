import type { DepositStatus } from '@/api/statuses';

// The deposits list's views: the name is what the address holds (?view=settling).
export const DEPOSIT_VIEWS = [
  { name: 'all', label: 'All', empty: 'No deposits yet. Activating a lease bills the first one.' },
  {
    name: 'settling',
    label: 'Being settled',
    status: 'IN_SETTLEMENT',
    empty: 'No deposit is waiting to be settled.',
  },
  {
    name: 'pending',
    label: 'Not fully collected',
    status: 'PENDING',
    empty: 'Every deposit has been collected.',
  },
  { name: 'held', label: 'Held', status: 'HELD', empty: 'No deposit is held in full.' },
  { name: 'settled', label: 'Settled', status: 'SETTLED', empty: 'No deposit is settled yet.' },
] as const satisfies readonly {
  name: string;
  label: string;
  status?: DepositStatus;
  empty: string;
}[];
