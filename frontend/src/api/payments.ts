import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiFile } from '@/lib/api';
import { fetchAllPages, usePagedList, type Warning } from './common';
import { invoiceKey, type AppliedCredit, type InvoiceDetail, type InvoiceType } from './invoices';
import { forgetMoney, useMoneyWrite } from './money';
import type { RazorpayRefundInfo, RazorpayRefundView } from './refunds';
import type { InvoiceStatus, LeaseStatus, PaymentStatus } from './statuses';

// Payments (ARCHITECTURE §5 "Payments"). Owner only. `PaymentView` is a payment on its invoice's
// page; `PaymentListItem` is one in a list, which also says what it's for.

// Money received outside the app, which the Owner records.
export const OFFLINE_METHODS = ['CASH', 'UPI_DIRECT', 'BANK_TRANSFER'] as const;
export type OfflineMethod = (typeof OFFLINE_METHODS)[number];

// Every method. The last two move money the app already holds.
export type PaymentMethod = 'RAZORPAY' | OfflineMethod | 'DEPOSIT_ADJUSTMENT' | 'CREDIT';

export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  RAZORPAY: 'Online (Razorpay)',
  CASH: 'Cash',
  UPI_DIRECT: 'UPI',
  BANK_TRANSFER: 'Bank transfer',
  DEPOSIT_ADJUSTMENT: 'From the deposit',
  CREDIT: 'From credit',
};

export type PaymentAction =
  'REVERSE' | 'CHECK' | 'RESOLVE_CAPTURE_PROBLEM' | 'REFUND_CAPTURE_PROBLEM';

// A payment on its invoice's page. In lists each row also says what it's for (PaymentListItem).
export interface PaymentView {
  id: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amountPaise: number; // the money received
  appliedPaise: number; // what its invoice took
  creditedPaise: number; // the rest, which became lease credit
  paidOn: string | null; // YYYY-MM-DD; null until it has arrived
  receiptNumber: string | null;
  reference: string | null;
  payer: { id: string; name: string } | null; // null on deposit and credit entries
  reversedAt: string | null;
  reversalReason: string | null;
  failureReason: string | null;
  captureProblem: string | null;
  captureResolvedAt: string | null;
  captureResolutionNote: string | null;
  lateCapture: boolean;
  // What a refund through Razorpay can still send back through it; null: it can't carry one.
  refundablePaise: number | null;
  // Where the latest refund of a capture problem's money stands; null: none was asked for.
  captureRefund: (RazorpayRefundInfo & { amountPaise: number }) | null;
  allowedActions: PaymentAction[];
  createdAt: string;
}

export interface PaymentListItem extends PaymentView {
  invoice: { id: string; number: string; type: InvoiceType; status: InvoiceStatus };
  lease: { id: string; status: LeaseStatus };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
}

// GET /payments' filters. Left out: not filtered.
export interface PaymentFilters {
  from?: string; // the day the money arrived, YYYY-MM-DD, both ends included
  to?: string;
  method?: PaymentMethod;
  status?: PaymentStatus;
  buildingId?: string;
  leaseId?: string;
  internal?: boolean; // true: only credit and deposit entries; false: only money received
  captureProblem?: true; // still waiting for the Owner
  lateCapture?: true;
}

export function usePayments(filters: PaymentFilters) {
  return usePagedList<PaymentListItem>(['payments', 'list'], '/payments', { ...filters });
}

// The PDF. 404 for a payment without a receipt number.
export function fetchReceipt(paymentId: string): Promise<Blob> {
  return apiFile(`/payments/${paymentId}/receipt`);
}

const theInvoice = ({ invoice }: { invoice: InvoiceDetail }): [readonly unknown[], unknown][] => [
  [invoiceKey(invoice.id), invoice],
];

export interface NewPayment {
  method: OfflineMethod;
  amountPaise: number;
  paidOn: string;
  payerTenantId: string;
  requestId: string; // useRequestId
  reference?: string;
}

export interface RecordedPayment {
  payment: PaymentView;
  invoice: InvoiceDetail;
  created: boolean; // false: this requestId was recorded before, and this is that payment
  credit: (AppliedCredit & { createdPaise: number }) | null; // null when created is false
}

export function useRecordPayment(invoiceId: string) {
  return useMoneyWrite(
    (body: NewPayment) =>
      apiFetch<RecordedPayment>(`/invoices/${invoiceId}/payments`, { method: 'POST', body }),
    theInvoice,
  );
}

export interface ReversedPayment {
  payment: PaymentView;
  invoice: InvoiceDetail;
  // changePaise: what the reversal did to the lease's credit. Negative: credit this payment had
  // made was taken back. Positive: credit that had paid this invoice is on the lease again.
  credit: AppliedCredit & { changePaise: number };
}

export function useReversePayment() {
  return useMoneyWrite(
    ({ id, reason }: { id: string; reason: string }) =>
      apiFetch<ReversedPayment>(`/payments/${id}/reverse`, { method: 'POST', body: { reason } }),
    theInvoice,
  );
}

export function useCheckPayment() {
  return useMoneyWrite(
    (id: string) =>
      apiFetch<CheckedPayment & { invoice: InvoiceDetail }>(`/payments/${id}/check`, {
        method: 'POST',
      }),
    theInvoice,
  );
}

// Says what the Owner did about a capture problem. Final, and it moves no money.
export function useResolveCaptureProblem() {
  return useMoneyWrite(({ id, note }: { id: string; note: string }) =>
    apiFetch<{ payment: PaymentListItem }>(`/payments/${id}/resolve-capture-problem`, {
      method: 'POST',
      body: { note },
    }),
  );
}

// Sends back what Razorpay captured. No requestId: a second one is refused while the first is on
// its way (REFUND_IN_PROGRESS) or once it has arrived.
export function useRefundCaptureProblem() {
  return useMoneyWrite((id: string) =>
    apiFetch<{
      payment: PaymentListItem;
      razorpayRefund: RazorpayRefundView;
      warnings: Warning[];
    }>(`/payments/${id}/refund-capture-problem`, { method: 'POST' }),
  );
}

// What Razorpay said about an online payment in progress. A discriminated union on `outcome`:
// only IN_PROGRESS has a time, from which a check lets go of the payment whatever happened.
export type CheckedPayment = { payment: PaymentListItem } & (
  | { outcome: 'IN_PROGRESS'; releasableAt: string }
  | { outcome: 'PAID' | 'NOT_PAID' | 'CAPTURE_PROBLEM'; releasableAt: null }
);

// Asks Razorpay about every online payment in progress on a lease's deposit invoice: what
// PAYMENT_IN_PROGRESS says is in the way. One after another; none is an answer too ([]: it
// finished by itself). Afterwards the leases are read again, refused previews included, since
// the way may now be clear.
export function useCheckDepositPayments(leaseId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const pending = await fetchAllPages<PaymentListItem>('/payments', {
        leaseId,
        status: 'PENDING',
      });
      const checked: CheckedPayment[] = [];
      for (const { id, invoice } of pending) {
        if (invoice.type === 'DEPOSIT') {
          checked.push(await apiFetch<CheckedPayment>(`/payments/${id}/check`, { method: 'POST' }));
        }
      }
      return checked;
    },
    onSettled: () => {
      forgetMoney(queryClient);
      return queryClient.invalidateQueries({ queryKey: ['leases'] });
    },
  });
}
