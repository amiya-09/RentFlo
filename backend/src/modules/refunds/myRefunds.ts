import type { Prisma } from '../../../generated/prisma/client.js';
import type { OutgoingPaymentMethod } from '../../../generated/prisma/enums.js';
import { tenantReference } from '../payments/payments.rules.js';
import { tenantStateOf, type TenantRefundState } from './razorpayRefund.views.js';

// A refund as the tenant portal shows it (piece 37), the same from the deposit and from lease
// credit: both ledgers have these columns.

// payeeTenantId is never sent: it only works out isMe.
export const myRefundSelect = {
  number: true,
  refundMethod: true,
  reference: true,
  payeeTenantId: true,
  payee: { select: { user: { select: { name: true } } } },
  razorpayRefund: { select: { state: true } }, // piece 38c
} satisfies Prisma.DepositTransactionSelect & Prisma.CreditTransactionSelect;

type MyRefundRow = Prisma.DepositTransactionGetPayload<{ select: typeof myRefundSelect }>;

export interface MyRefundView {
  number: string; // RFD-2026-000001
  method: OutgoingPaymentMethod;
  // The UTR, only for the person who was paid: they need it to find the money in their bank, and
  // it's free text that may hold their UPI ID. Null too when it holds one of Razorpay's ids.
  reference: string | null;
  payee: { name: string; isMe: boolean };
  undone: boolean;
  // Only on a refund through Razorpay (piece 38c): how far it got. Never Razorpay's ids.
  razorpay?: { state: TenantRefundState };
}

// `row` is a REFUND, whose number, method and payee are always set (CHECK).
export function toMyRefund(row: MyRefundRow, tenantId: string, undone: boolean): MyRefundView {
  const isMe = row.payeeTenantId === tenantId;
  return {
    number: row.number!,
    method: row.refundMethod!,
    reference: isMe ? tenantReference(row.reference) : null,
    payee: { name: row.payee!.user.name, isMe },
    undone,
    ...(row.razorpayRefund === null
      ? {}
      : { razorpay: { state: tenantStateOf(row.razorpayRefund.state) } }),
  };
}
