import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { fetchAllPages, usePagedList, type Warning } from './common';
import type { LeaseDetail } from './leases';
import { useMoneyWrite } from './money';
import type { PaymentListItem } from './payments';
import type { RazorpayRefundState } from './statuses';

// Refunds that go back through Razorpay (ARCHITECTURE §5 "Refunds through Razorpay"): of a
// deposit, of a lease's credit, and of a capture problem. The refunds paid by hand are rows of the
// deposit's and the credit's own statements.

// On the row it belongs to. `id` is for the check.
export interface RazorpayRefundInfo {
  id: string;
  state: RazorpayRefundState;
  razorpayRefundId: string | null; // rfnd_…, to find it in Razorpay's dashboard
  failureReason: string | null; // Razorpay's words, on FAILED
  returnedAsCredit: boolean; // failed after its deposit was settled: the money is lease credit
}

// The answer to asking for a refund, or checking one.
export interface RazorpayRefundView extends RazorpayRefundInfo {
  number: string | null; // RFD-…; null for a capture problem: no money leaves our books
  amountPaise: number;
  sourcePaymentId: string; // the online payment it goes back through
  requestedAt: string;
  processedAt: string | null;
  failedAt: string | null;
}

export type RefundKind = 'DEPOSIT' | 'CREDIT' | 'CAPTURE_PROBLEM';

// The deposit, lease or payment it belongs to comes back too; the screens read it again instead,
// with everything else about money (useMoneyWrite).
export interface CheckedRefund {
  kind: RefundKind;
  razorpayRefund: RazorpayRefundView;
  problem: string | null; // Razorpay's answer can't be about this refund: nothing changed
}

// ── Every refund through Razorpay in one list (piece 51) ──

export interface RazorpayRefundListItem extends RazorpayRefundInfo {
  kind: RefundKind;
  number: string | null; // RFD-…; null for a capture problem
  amountPaise: number;
  requestedAt: string;
  processedAt: string | null;
  failedAt: string | null;
  payee: { id: string; name: string } | null; // who the money goes to
  depositId: string | null; // a deposit's refund
  lease: { id: string };
  flat: { id: string; number: string };
  building: { id: string; name: string };
  invoice: { id: string; number: string }; // what the payment it goes back through was for
  allowedActions: 'CHECK'[];
}

// GET /razorpay-refunds' filter. Left out: finished and unfinished.
export interface RefundFilters {
  unfinished?: boolean;
}

export function useRazorpayRefunds(filters: RefundFilters) {
  return usePagedList<RazorpayRefundListItem>(['refunds', 'list'], '/razorpay-refunds', {
    ...filters,
  });
}

export function useCheckRefund() {
  return useMoneyWrite((id: string) =>
    apiFetch<CheckedRefund>(`/razorpay-refunds/${id}/check`, { method: 'POST' }),
  );
}

// ── Asking for a refund of a deposit or of a lease's credit (piece 49) ──

export const REFUND_METHODS = ['UPI', 'BANK_TRANSFER', 'CASH', 'RAZORPAY'] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

export const REFUND_METHOD_LABEL: Record<RefundMethod, string> = {
  UPI: 'UPI',
  BANK_TRANSFER: 'bank transfer',
  CASH: 'cash',
  RAZORPAY: 'Razorpay',
};

// One the Owner has paid themselves, or one Razorpay sends back through an online payment.
export type RefundBody = { requestId: string; amountPaise: number } & (
  | {
      method: 'UPI' | 'BANK_TRANSFER' | 'CASH';
      paidOn: string;
      payeeTenantId: string;
      reference?: string;
    }
  | { method: 'RAZORPAY'; sourcePaymentId: string }
);

export interface AskedRefund {
  created: boolean; // false: this requestId was used before, and this is that refund
  razorpayRefund: RazorpayRefundView | null; // null: the Owner paid it themselves
  warnings: Warning[]; // RAZORPAY_REFUSED, RAZORPAY_NO_ANSWER, RAZORPAY_BUSY
}

// The online payments a refund can go back through: of this lease, and for a deposit also of the
// leases it renews, since the deposit moved along with them. Only those with something left to
// send back (refundablePaise), made by someone on this lease.
export function useRefundSources(kind: 'DEPOSIT' | 'CREDIT', leaseId: string) {
  return useQuery({
    queryKey: ['payments', 'refund-sources', kind, leaseId],
    queryFn: async ({ signal }) => {
      const sources: PaymentListItem[] = [];
      let members: Set<string> | null = null;
      let next: string | null = leaseId;
      while (next !== null) {
        const { lease }: { lease: LeaseDetail } = await apiFetch(`/leases/${next}`, { signal });
        members ??= new Set(lease.tenants.map((tenant) => tenant.id));
        const payments = await fetchAllPages<PaymentListItem>(
          '/payments',
          { leaseId: next, method: 'RAZORPAY', status: 'SUCCEEDED' },
          signal,
        );
        sources.push(...payments);
        next = kind === 'DEPOSIT' ? (lease.previousLease?.id ?? null) : null;
      }
      return sources.filter(
        ({ refundablePaise, payer }) =>
          (refundablePaise ?? 0) > 0 && payer !== null && members?.has(payer.id) === true,
      );
    },
  });
}
