import { apiFetch, apiFile } from '@/lib/api';
import { usePagedList } from './common';
import type { InvoiceType } from './invoices';
import type { MyInvoiceDetail } from './myInvoices';
import type { MyLeaseRef } from './myLeases';
import type { PaymentMethod } from './payments';
import type { InvoiceStatus, PaymentStatus } from './statuses';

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

// A payment in the list, which also says what it was for.
export interface MyPaymentListItem extends MyPayment, MyLeaseRef {
  invoice: { id: string; number: string; type: InvoiceType; status: InvoiceStatus };
}

// `mine`: only the ones they paid themselves, without their roommates'.
export function useMyPayments(filters: { mine?: true; leaseId?: string; limit?: number }) {
  return usePagedList<MyPaymentListItem>(['my', 'payments', 'list'], '/me/payments', {
    ...filters,
  });
}

export function fetchMyReceipt(paymentId: string): Promise<Blob> {
  return apiFile(`/me/payments/${paymentId}/receipt`);
}

// ── Paying online (ARCHITECTURE §5 "Checkout") ──

// What Razorpay's window needs. The key id is public; the secret never leaves our server.
export interface Checkout {
  created: boolean; // false: the order they already had for this amount
  paymentId: string;
  orderId: string;
  keyId: string;
  amountPaise: number;
  currency: 'INR';
  businessName: string;
  invoiceNumber: string;
  payer: { name: string; email: string; phone: string | null };
  timeoutSeconds: number; // how long the window may stay open
}

// Starts paying, or carries on: the same amount again gives back the same order, never a second
// one. `confirmNeedsCheck`: they were told an earlier payment waits for the Owner, and pay anyway.
export function startCheckout(
  invoiceId: string,
  body: { amountPaise: number; confirmNeedsCheck?: true },
): Promise<Checkout> {
  return apiFetch<Checkout>(`/me/invoices/${invoiceId}/pay`, { method: 'POST', body });
}

// What Razorpay's window hands the page after a payment. The signature is what our server checks:
// nothing the browser says counts as paid.
export interface CheckoutProof {
  razorpayPaymentId: string;
  razorpaySignature: string;
}

export interface VerifiedCheckout {
  outcome: 'PAID' | 'CONFIRMING' | 'NEEDS_CHECK';
  payment: MyPaymentListItem;
  invoice: MyInvoiceDetail;
}

// Safe to send again: it only asks our server to look.
export function verifyCheckout(
  paymentId: string,
  proof: CheckoutProof,
  signal: AbortSignal,
): Promise<VerifiedCheckout> {
  return apiFetch<VerifiedCheckout>(`/me/payments/${paymentId}/verify`, {
    method: 'POST',
    body: proof,
    signal,
  });
}

export async function fetchMyPayment(id: string, signal: AbortSignal): Promise<MyPaymentListItem> {
  return (await apiFetch<{ payment: MyPaymentListItem }>(`/me/payments/${id}`, { signal })).payment;
}
