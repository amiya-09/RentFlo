import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { fetchAllPages } from './common';
import type { InvoiceType } from './invoices';
import { forgetMoney } from './money';
import type { InvoiceStatus, LeaseStatus, PaymentStatus } from './statuses';

// Payments as the API lists them (the backend's PaymentListItem). On the lease page since
// piece 44; the payment screens are piece 48.

export type PaymentMethod =
  'RAZORPAY' | 'CASH' | 'UPI_DIRECT' | 'BANK_TRANSFER' | 'DEPOSIT_ADJUSTMENT' | 'CREDIT';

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
  refundablePaise: number | null;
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
