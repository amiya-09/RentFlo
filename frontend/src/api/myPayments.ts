import type { PaymentMethod } from './payments';
import type { PaymentStatus } from './statuses';

// The tenant portal's payments (ARCHITECTURE §5 "Payments"), from the backend's
// myPayments.service.ts. Everybody on a lease sees all of its payments.

// NEEDS_CHECK exists only here: Razorpay took money that doesn't match the payment, so the Owner
// has to look. The Owner's side stores it as FAILED, but a tenant who reads "failed" pays again.
export type MyPaymentStatus = PaymentStatus | 'NEEDS_CHECK';

export interface MyPayment {
  id: string;
  method: PaymentMethod;
  status: MyPaymentStatus;
  amountPaise: number;
  appliedPaise: number; // what its invoice took
  creditedPaise: number; // the rest, kept as credit on the lease
  paidOn: string | null; // YYYY-MM-DD, the day it arrived; null until it has
  receiptNumber: string | null; // null: there is no receipt
  reference: string | null;
  payer: { name: string; isMe: boolean } | null; // null: paid from credit or the deposit
  failureReason: string | null; // only for the person who paid
  reversedAt: string | null; // a timestamp
  createdAt: string;
}
