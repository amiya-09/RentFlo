import type { Dashboard, DashboardCounts } from '@/api/dashboard';
import { formatMonth } from '@/lib/dates';
import { plural } from '@/lib/text';
import { EXPIRING_DAYS } from '@/pages/leases/leaseViews';

// What the home page says about each count, and the list it opens: the list whose filter the
// server counted. Most pressing first.

export interface HomeCount {
  key: keyof DashboardCounts;
  to: string;
  one: string; // after a 1
  many: string;
  what: string; // what to do about it
}

export const HOME_COUNTS: readonly HomeCount[] = [
  {
    key: 'rentUnbilled',
    to: '/leases?view=unbilled',
    one: 'lease with rent not billed',
    many: 'leases with rent not billed',
    what: "The monthly billing normally does this, so check that it's running.",
  },
  {
    key: 'captureProblems',
    to: '/payments?view=problems',
    one: 'online payment that needs you',
    many: 'online payments that need you',
    what: "Razorpay took money that couldn't be counted. Refund it or say what you did.",
  },
  {
    key: 'overdueInvoices',
    to: '/invoices?overdue=true',
    one: 'overdue invoice',
    many: 'overdue invoices',
    what: 'Unpaid, or part paid, after the due date.',
  },
  {
    key: 'leasesNeedingEnding',
    to: '/leases?view=needs-ending',
    one: 'lease to end',
    many: 'leases to end',
    what: 'The last day has passed. Ending it bills the final rent and frees the flat.',
  },
  {
    key: 'renewalsReady',
    to: '/leases?view=renewals',
    one: 'renewal to activate',
    many: 'renewals to activate',
    what: 'The new lease can take over from the old one now.',
  },
  {
    key: 'depositsInSettlement',
    to: '/deposits?view=settling',
    one: 'deposit to settle',
    many: 'deposits to settle',
    what: 'The tenants have left. Deduct what they owe and refund the rest.',
  },
  {
    key: 'leasesWithCreditToRefund',
    to: '/leases?view=credit',
    one: 'ended lease with credit to refund',
    many: 'ended leases with credit to refund',
    what: 'No bill will use this money any more, so it goes back to the tenant.',
  },
  {
    key: 'unfinishedRefunds',
    to: '/refunds?view=unfinished',
    one: 'refund waiting for Razorpay',
    many: 'refunds waiting for Razorpay',
    what: 'Usually finishes by itself. Check one that takes long.',
  },
  {
    key: 'leasesExpiring',
    to: '/leases?view=expiring',
    one: `lease with its last day in ${EXPIRING_DAYS} days`,
    many: `leases with their last day in ${EXPIRING_DAYS} days`,
    what: 'Renew, or get ready for the move-out.',
  },
];

// "November 2026: 3 leases. December 2026: 5 leases."
export function unbilledText(months: Dashboard['unbilledMonths']): string {
  return months
    .map(({ month, leases }) => `${formatMonth(month)}: ${plural(leases, 'lease')}.`)
    .join(' ');
}
