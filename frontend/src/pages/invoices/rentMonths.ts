import type { InvoiceListItem } from '@/api/invoices';
import type { LeaseDetail } from '@/api/leases';
import { monthsFrom } from '@/lib/dates';

// The months of a lease that can have a rent invoice, and which of them do. The server's rule
// (POST /invoices/generate): from the first month to the current one, and no later than the
// month of the last day. It checks again, so a month listed here in error is refused, not billed.
export function rentMonths(
  lease: Pick<LeaseDetail, 'startDate' | 'moveOutDate'>,
  today: string,
  invoices: readonly InvoiceListItem[],
): { month: string; invoice: InvoiceListItem | null }[] {
  const { startDate, moveOutDate } = lease;
  const last = moveOutDate !== null && moveOutDate < today ? moveOutDate : today;
  return monthsFrom(startDate.slice(0, 7), last.slice(0, 7)).map((month) => ({
    month,
    invoice: invoices.find((invoice) => invoice.periodStart?.slice(0, 7) === month) ?? null,
  }));
}
