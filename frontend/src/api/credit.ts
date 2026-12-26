import { apiFetch } from '@/lib/api';
import { usePagedList } from './common';
import type { AppliedCredit } from './invoices';
import { leaseKey, type LeaseDetail } from './leases';
import { useMoneyWrite } from './money';
import type { PaymentMethod } from './payments';
import type { AskedRefund, RazorpayRefundInfo, RefundBody, RefundMethod } from './refunds';

// A lease's credit (ARCHITECTURE §5 "Lease credit"): money the tenants are ahead by. Owner only.
// The balance itself is on the lease (creditBalancePaise).

export type CreditEntryType =
  | 'OVERPAYMENT'
  | 'CREDIT_NOTE'
  | 'TRANSFER_IN'
  | 'APPLIED'
  | 'REFUND'
  | 'TRANSFER_OUT'
  | 'SETTLEMENT_TRANSFER'
  | 'REVERSAL'
  | 'APPLIED_REVERSAL'
  | 'REFUND_REVERSAL'
  | 'SETTLEMENT_RETURN'
  | 'DEPOSIT_RELEASE'
  | 'REFUND_RETURN';

export interface CreditEntry {
  id: string;
  type: CreditEntryType;
  amountPaise: number; // signed: + into credit, − out of it
  balanceAfterPaise: number;
  reason: string | null;
  occurredOn: string; // YYYY-MM-DD
  createdAt: string;
  creditNoteNumber: string | null;
  invoice: { id: string; number: string } | null;
  payment: { id: string; method: PaymentMethod } | null;
  // A refund; on a REFUND_REVERSAL, the refund it undid.
  refund: {
    id: string;
    number: string;
    method: RefundMethod;
    reference: string | null;
    payee: { id: string; name: string };
    razorpay?: RazorpayRefundInfo;
  } | null;
  reversedById: string | null;
  allowedActions: ('REVERSE' | 'CHECK')[];
}

// The statement, newest first.
export function useCreditStatement(leaseId: string) {
  return usePagedList<CreditEntry>(['credit', leaseId], `/leases/${leaseId}/credit`);
}

const theLease = ({ lease }: { lease: LeaseDetail }): [readonly unknown[], unknown][] => [
  [leaseKey(lease.id), lease],
];

export interface RefundedCredit extends AskedRefund {
  lease: LeaseDetail;
  credit: AppliedCredit; // what's still owed is paid first
}

export function useRefundCredit(leaseId: string) {
  return useMoneyWrite(
    (body: RefundBody) =>
      apiFetch<RefundedCredit>(`/leases/${leaseId}/credit/refunds`, { method: 'POST', body }),
    theLease,
  );
}

// Undoes a refund the Owner had recorded themselves.
export function useReverseCreditRefund(leaseId: string) {
  return useMoneyWrite(
    ({ refundId, reason }: { refundId: string; reason: string }) =>
      apiFetch<{ lease: LeaseDetail; credit: AppliedCredit }>(
        `/leases/${leaseId}/credit/refunds/${refundId}/reverse`,
        { method: 'POST', body: { reason } },
      ),
    theLease,
  );
}
