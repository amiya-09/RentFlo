import type {
  CreditTransactionType,
  DepositStatus,
  PaymentMethod,
} from '../../../generated/prisma/enums.js';

// The payment rules as pure values and functions (no database). ARCHITECTURE §2.7, §3.3, §3.4.

// Money the Owner received outside the app and enters by hand.
export type OfflineMethod = Extract<PaymentMethod, 'CASH' | 'UPI_DIRECT' | 'BANK_TRANSFER'>;
export const OFFLINE_METHODS = [
  'CASH',
  'UPI_DIRECT',
  'BANK_TRANSFER',
] as const satisfies readonly OfflineMethod[];

// The least Razorpay accepts: ₹1. The portal offers "Pay" only from here on.
export const MIN_ONLINE_PAYMENT_PAISE = 100;

// How long a checkout stays open: Checkout closes its window then (timeoutSeconds), and the poll
// starts giving up on an order nobody has tried to pay. One number, so the window never outlives
// the order's reservation by design.
export const CHECKOUT_MINUTES = 30;

// Entries that move money between our own ledgers: nothing arrived, so no receipt, and
// "money received" leaves them out.
export const INTERNAL_METHODS = [
  'CREDIT',
  'DEPOSIT_ADJUSTMENT',
] as const satisfies readonly PaymentMethod[];

// Razorpay's id of a payment, an order or a refund, as a whole word: "pay_", "order_" or "rfnd_"
// and 14 letters or digits.
const RAZORPAY_ID = /\b(pay|order|rfnd)_[A-Za-z0-9]{14}\b/;

// The reference as a tenant may see it. The Owner records a capture that didn't match by hand,
// with Razorpay's id as the reference (§3.3), or a refund made in Razorpay's dashboard with that
// one's, and the portal never shows those ids. Left out whole, because what's around the id
// explains it.
export function tenantReference(reference: string | null): string | null {
  return reference !== null && RAZORPAY_ID.test(reference) ? null : reference;
}

// Razorpay took money that doesn't match this payment, and the Owner hasn't dealt with it yet.
// The same condition as a database filter: openCaptureProblem (payments.service.ts).
export function hasOpenCaptureProblem(payment: {
  captureProblem: string | null;
  captureResolvedAt: Date | null;
}): boolean {
  return payment.captureProblem !== null && payment.captureResolvedAt === null;
}

// What the Owner can undo with a reversal: entries made by hand, lease credit paying an
// invoice, and a deduction from a deposit being settled (piece 27b; only while it is). Razorpay
// money really arrived, so it's refunded instead.
export type ReversibleMethod =
  OfflineMethod | Extract<PaymentMethod, 'CREDIT' | 'DEPOSIT_ADJUSTMENT'>;
export const REVERSIBLE_METHODS = [
  ...OFFLINE_METHODS,
  'CREDIT',
  'DEPOSIT_ADJUSTMENT',
] as const satisfies readonly ReversibleMethod[];

export function isReversibleMethod(method: PaymentMethod): method is ReversibleMethod {
  const reversible: readonly PaymentMethod[] = REVERSIBLE_METHODS;
  return reversible.includes(method);
}

// The credit ledger row that undoes a payment, or null when it never touched credit.
// - A CREDIT payment used credit, so its reversal gives all of it back (+).
// - An offline payment may have created credit from its excess, which is taken back (−).
// - A deduction never has an excess (amount = applied), so it gets null; its money goes back
//   into the deposit instead (deposits.ledger.ts).
export function creditReversalFor(payment: {
  method: ReversibleMethod;
  amountPaise: number;
  appliedPaise: number;
}): {
  type: Extract<CreditTransactionType, 'REVERSAL' | 'APPLIED_REVERSAL'>;
  amountPaise: number;
} | null {
  if (payment.method === 'CREDIT') {
    return { type: 'APPLIED_REVERSAL', amountPaise: payment.amountPaise };
  }
  const excessPaise = payment.amountPaise - payment.appliedPaise;
  return excessPaise === 0 ? null : { type: 'REVERSAL', amountPaise: -excessPaise };
}

// Money can be collected into a deposit, or taken back out by a reversal, only in these. Once
// the lease has ended the balance is being settled and mustn't change underneath.
export const OPEN_DEPOSIT_STATUSES = [
  'PENDING',
  'HELD',
] as const satisfies readonly DepositStatus[];

// A deposit being collected is HELD only once all of it is in: ₹20,000 of ₹60,000 stays
// PENDING. `requiredPaise` is the lease's depositPaise.
export function depositStatusFor(
  balancePaise: number,
  requiredPaise: number,
): Extract<DepositStatus, 'PENDING' | 'HELD'> {
  return balancePaise >= requiredPaise ? 'HELD' : 'PENDING';
}
