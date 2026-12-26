import { apiFetch } from '@/lib/api';
import { useMoneyWrite } from './money';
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

export function useCheckRefund() {
  return useMoneyWrite((id: string) =>
    apiFetch<CheckedRefund>(`/razorpay-refunds/${id}/check`, { method: 'POST' }),
  );
}
