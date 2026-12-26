// The status values the API sends, as lists and as types (the backend's Prisma enums).
//
// `as const` keeps each list's exact strings ('DRAFT', not just string), and
// `(typeof LIST)[number]` turns the list into the union of its items: "any one element of
// this array". One source for both, so a filter's options and the type can't disagree.

export const LEASE_STATUSES = ['DRAFT', 'ACTIVE', 'NOTICE', 'ENDED', 'CANCELLED'] as const;
export type LeaseStatus = (typeof LEASE_STATUSES)[number];

export const INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'VOID', 'CLOSED'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'REVERSED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const DEPOSIT_STATUSES = ['PENDING', 'HELD', 'IN_SETTLEMENT', 'SETTLED'] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

// A refund sent through Razorpay (RazorpayRefundState).
export const RAZORPAY_REFUND_STATES = ['REQUESTED', 'PENDING', 'PROCESSED', 'FAILED'] as const;
export type RazorpayRefundState = (typeof RAZORPAY_REFUND_STATES)[number];

// Where a tenant's login stands (the backend works it out on every read).
export const ACCOUNT_STATUSES = [
  'DISABLED',
  'ACTIVE',
  'INVITE_PENDING',
  'INVITE_EXPIRED',
  'NO_INVITE',
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
