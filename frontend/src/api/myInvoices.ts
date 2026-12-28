import { useQuery } from '@tanstack/react-query';
import { apiFetch, apiFile } from '@/lib/api';
import { usePagedList } from './common';
import type { InvoiceLineKind, InvoiceType } from './invoices';
import type { MyLeaseRef } from './myLeases';
import type { MyPayment } from './myPayments';
import type { InvoiceStatus } from './statuses';

// The tenant portal's invoices (ARCHITECTURE §5 "Invoices"), from the backend's
// myInvoices.service.ts. Everybody on a lease sees all of its invoices.

export interface MyInvoice extends MyLeaseRef {
  id: string;
  number: string;
  type: InvoiceType;
  status: InvoiceStatus;
  overdue: boolean;
  issueDate: string; // YYYY-MM-DD
  dueDate: string;
  periodStart: string | null; // rent only
  periodEnd: string | null;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number; // still owed; 0 when void or closed
  pendingPaise: number; // being paid online now, by anybody
  availablePaise: number; // the most I can pay: what others are paying is taken off
  canPay: boolean;
}

export interface MyInvoiceDetail extends MyInvoice {
  lines: { kind: InvoiceLineKind; description: string; amountPaise: number }[];
  daysBilled: number | null; // rent only
  daysInMonth: number | null;
  creditNotes: {
    number: string | null;
    amountPaise: number;
    reason: string | null;
    occurredOn: string;
  }[];
  payments: MyPayment[]; // oldest first
}

export const myInvoiceKey = (id: string) => ['my', 'invoices', 'one', id] as const;

export function useMyInvoices(filters: { unpaid?: true; leaseId?: string }) {
  return usePagedList<MyInvoice>(['my', 'invoices', 'list'], '/me/invoices', { ...filters });
}

export function useMyInvoice(id: string) {
  return useQuery({
    queryKey: myInvoiceKey(id),
    queryFn: async ({ signal }) =>
      (await apiFetch<{ invoice: MyInvoiceDetail }>(`/me/invoices/${id}`, { signal })).invoice,
  });
}

export function fetchMyInvoicePdf(id: string): Promise<Blob> {
  return apiFile(`/me/invoices/${id}/pdf`);
}
