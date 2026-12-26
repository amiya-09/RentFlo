import type { InvoiceType } from './invoices';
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

export interface PaymentListItem {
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
  invoice: { id: string; number: string; type: InvoiceType; status: InvoiceStatus };
  lease: { id: string; status: LeaseStatus };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
}
