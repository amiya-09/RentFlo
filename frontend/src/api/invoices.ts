import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { fetchAllPages, usePagedList, type Warning } from './common';
import type { LeaseMember } from './leases';
import { useMoneyWrite } from './money';
import type { PaymentView } from './payments';
import type { DepositStatus, InvoiceStatus, LeaseStatus } from './statuses';

// Invoices (ARCHITECTURE §5 "Invoices"). Owner only. `InvoiceListItem` is an invoice in a list:
// GET /invoices and the lease's page. `InvoiceDetail` is GET /invoices/:id.

export const INVOICE_TYPES = ['RENT', 'DEPOSIT', 'CHARGE'] as const;
export type InvoiceType = (typeof INVOICE_TYPES)[number];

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

export type InvoiceLineKind = 'RENT' | 'PRORATION_ADJUSTMENT' | 'DEPOSIT' | 'UTILITY' | 'OTHER';

export interface InvoiceLine {
  id: string;
  kind: InvoiceLineKind;
  description: string;
  amountPaise: number; // negative on a PRORATION_ADJUSTMENT
}

export interface CreditNote {
  id: string;
  number: string | null;
  amountPaise: number;
  reason: string | null;
  occurredOn: string;
  createdAt: string;
}

export type InvoiceAction = 'RECORD_PAYMENT' | 'ISSUE_CREDIT_NOTE' | 'VOID';

export interface InvoiceDetail extends InvoiceListItem {
  lines: InvoiceLine[];
  creditNotes: CreditNote[];
  creditedPaise: number;
  creditablePaise: number; // the most a new credit note can be for
  payments: PaymentView[]; // reversed ones too, oldest first
  pendingPaise: number; // online payments in progress
  availablePaise: number; // what a payment can still put on it; more becomes credit
  members: LeaseMember[]; // who can be the payer, primary first
  deposit: {
    id: string;
    status: DepositStatus;
    balancePaise: number;
    requiredPaise: number;
  } | null; // DEPOSIT invoices only
  allowedActions: InvoiceAction[];
  daysBilled: number | null; // RENT only
  daysInMonth: number | null;
  voidedAt: string | null;
  voidReason: string | null;
  closedAt: string | null;
  createdAt: string;
}

// Where credit went when a write made some: the lease's unpaid invoices first, then (on an
// ended lease whose deposit is being settled) into the deposit; the rest stays on the lease.
export interface AppliedCredit {
  applied: { invoiceId: string; number: string; paymentId: string; amountPaise: number }[];
  balancePaise: number; // credit on the lease afterwards
  sweptPaise: number; // moved into the deposit
}

// GET /invoices' filters. Left out: not filtered.
export interface InvoiceFilters {
  status?: InvoiceStatus;
  type?: InvoiceType;
  overdue?: true;
  month?: string; // YYYY-MM, the month it bills: only rent has one
  buildingId?: string;
  leaseId?: string;
}

const INVOICES_KEY = ['invoices'] as const;
export const invoiceKey = (id: string) => [...INVOICES_KEY, 'one', id] as const;

export function useInvoices(filters: InvoiceFilters) {
  return usePagedList<InvoiceListItem>([...INVOICES_KEY, 'list'], '/invoices', { ...filters });
}

export function useInvoice(id: string) {
  return useQuery({
    queryKey: invoiceKey(id),
    queryFn: async ({ signal }) =>
      (await apiFetch<{ invoice: InvoiceDetail }>(`/invoices/${id}`, { signal })).invoice,
  });
}

// Every rent invoice of a lease, to know which of its months have one. One a month, so 100 to
// a page covers eight years.
export function useRentInvoices(leaseId: string) {
  return useQuery({
    queryKey: [...INVOICES_KEY, 'rent-of', leaseId],
    queryFn: ({ signal }) =>
      fetchAllPages<InvoiceListItem>('/invoices', { leaseId, type: 'RENT' }, signal),
  });
}

const theInvoice = ({ invoice }: { invoice: InvoiceDetail }): [readonly unknown[], unknown][] => [
  [invoiceKey(invoice.id), invoice],
];

export interface GeneratedRent {
  invoice: InvoiceDetail;
  created: boolean; // false: the month had its invoice already, and this is it
  warnings: Warning[]; // RENT_MONTH_WAIVED
}

export function useGenerateRent(leaseId: string) {
  return useMoneyWrite(
    (month: string) =>
      apiFetch<GeneratedRent>('/invoices/generate', { method: 'POST', body: { leaseId, month } }),
    theInvoice,
  );
}

export const CHARGE_LINE_KINDS = ['OTHER', 'UTILITY'] as const;
export type ChargeLineKind = (typeof CHARGE_LINE_KINDS)[number];

export interface NewChargeLine {
  kind: ChargeLineKind;
  description: string;
  amountPaise: number;
}

// `requestId`: sent again with the same lines, it answers with the charge already raised
// (useSentOnce).
export function useRaiseCharge(leaseId: string) {
  return useMoneyWrite(
    (charge: { lines: NewChargeLine[]; requestId: string }) =>
      apiFetch<{ invoice: InvoiceDetail }>('/invoices', {
        method: 'POST',
        body: { leaseId, ...charge },
      }),
    theInvoice,
  );
}

export interface IssuedCreditNote {
  creditNote: { id: string; number: string; amountPaise: number };
  invoice: InvoiceDetail;
  // null when this is the answer to the same request sent again: where the credit went was only
  // known the first time.
  credit: AppliedCredit | null;
}

export function useIssueCreditNote(invoiceId: string) {
  return useMoneyWrite(
    (body: { amountPaise: number; reason: string; requestId: string }) =>
      apiFetch<IssuedCreditNote>(`/invoices/${invoiceId}/credit-notes`, { method: 'POST', body }),
    theInvoice,
  );
}

export function useVoidInvoice(invoiceId: string) {
  return useMoneyWrite(
    (reason: string) =>
      apiFetch<{ invoice: InvoiceDetail; warnings: Warning[] }>(`/invoices/${invoiceId}/void`, {
        method: 'POST',
        body: { reason },
      }),
    theInvoice,
  );
}
