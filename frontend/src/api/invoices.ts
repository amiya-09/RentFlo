import type { InvoiceStatus, LeaseStatus } from './statuses';

// Invoices as the API lists them (the backend's InvoiceListItem). On the lease page since
// piece 44; the invoice screens are piece 47.

export type InvoiceType = 'RENT' | 'DEPOSIT' | 'CHARGE';

export const INVOICE_TYPE_LABEL: Record<InvoiceType, string> = {
  RENT: 'Rent',
  DEPOSIT: 'Deposit',
  CHARGE: 'Charge',
};

export interface InvoiceListItem {
  id: string;
  number: string;
  type: InvoiceType;
  status: InvoiceStatus;
  overdue: boolean;
  issueDate: string; // YYYY-MM-DD
  dueDate: string;
  periodStart: string | null; // RENT only
  periodEnd: string | null;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number; // still owed; 0 when VOID or CLOSED
  lease: { id: string; status: LeaseStatus };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  billTo: { id: string; name: string } | null;
}

export interface InvoiceSummary {
  count: number; // every invoice on the lease
  unpaidCount: number;
  overdueCount: number;
  outstandingPaise: number;
}
