import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { usePagedList, type Warning } from './common';
import type { InvoiceType } from './invoices';
import type { LeaseMember } from './leases';
import { useMoneyWrite } from './money';
import type { PaymentListItem, PaymentMethod } from './payments';
import type { AskedRefund, RazorpayRefundInfo, RefundBody, RefundMethod } from './refunds';
import type { DepositStatus, InvoiceStatus, LeaseStatus, PaymentStatus } from './statuses';

// Deposits (ARCHITECTURE §5 "Deposits"). Owner only. `DepositListItem` is one in GET /deposits,
// `DepositDetail` is GET /deposits/:id, with its settlement and its statement.

export interface DepositListItem {
  id: string;
  status: DepositStatus;
  requiredPaise: number;
  balancePaise: number; // held now
  waitingCreditPaise: number; // lease credit that settling will use too
  settledAt: string | null;
  lease: { id: string; status: LeaseStatus; moveOutDate: string | null; endedAt: string | null };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  primaryTenant: { id: string; name: string } | null;
}

export type DepositEntryType =
  | 'COLLECTION'
  | 'TRANSFER_IN'
  | 'CREDIT_TRANSFER'
  | 'DEDUCTION'
  | 'RENT_ADJUSTMENT' // retired; no row has it
  | 'REFUND'
  | 'TRANSFER_OUT'
  | 'REVERSAL'
  | 'DEDUCTION_REVERSAL'
  | 'REFUND_REVERSAL'
  | 'CREDIT_RETURN'
  | 'RELEASE';

export interface DepositEntry {
  id: string;
  type: DepositEntryType;
  amountPaise: number; // signed: + into the deposit, − out of it
  balanceAfterPaise: number;
  occurredOn: string; // YYYY-MM-DD
  createdAt: string;
  reason: string | null;
  invoice: { id: string; number: string; type: InvoiceType } | null;
  payment: {
    id: string;
    method: PaymentMethod;
    status: PaymentStatus;
    receiptNumber: string | null;
  } | null;
  number: string | null; // RFD-… of a refund
  refundMethod: RefundMethod | null;
  reference: string | null;
  payee: { id: string; name: string } | null;
  reversesId: string | null;
  reversedById: string | null; // a refund that was undone
  razorpay?: RazorpayRefundInfo; // only on a refund through Razorpay
  fromLease: { id: string; startDate: string } | null;
  toLease: { id: string; startDate: string } | null;
  allowedActions: ('REVERSE' | 'CHECK')[];
}

// One unpaid invoice, and how the settlement would pay it: waiting credit first, then the deposit.
export interface SettlementRow {
  invoiceId: string;
  number: string;
  type: InvoiceType;
  description: string | null;
  lease: { id: string; startDate: string; current: boolean }; // or an earlier one it renews
  dueDate: string;
  duePaise: number;
  fromCreditPaise: number;
  proposedPaise: number;
}

export type DepositAction = 'DEDUCT' | 'REFUND' | 'SETTLE';

export type DepositOutcome =
  'FULLY_REFUNDED' | 'PARTIALLY_REFUNDED' | 'FORFEITED' | 'TRANSFERRED' | 'NOTHING_HELD';

export interface DepositDetail extends DepositListItem {
  tenants: LeaseMember[]; // primary first: who a refund can go to
  depositInvoice: { id: string; number: string; status: InvoiceStatus } | null;
  settlement: {
    unpaid: SettlementRow[];
    unpaidPaise: number;
    refundDuePaise: number;
    shortfallPaise: number; // still owed once the deposit and the credit are used up
  } | null; // only while IN_SETTLEMENT
  totals: {
    collectedPaise: number;
    transferredPaise: number;
    creditPaise: number;
    deductedPaise: number;
    refundedPaise: number;
    releasedPaise: number;
  };
  outcome: DepositOutcome | null; // once SETTLED
  statement: DepositEntry[]; // oldest first, as recorded: never sort it by date
  allowedActions: DepositAction[];
}

const depositKey = (id: string) => ['deposits', 'one', id] as const;

export function useDeposits(filters: { status?: DepositStatus }) {
  return usePagedList<DepositListItem>(['deposits', 'list'], '/deposits', { ...filters });
}

export function useDeposit(id: string) {
  return useQuery({
    queryKey: depositKey(id),
    queryFn: async ({ signal }) =>
      (await apiFetch<{ deposit: DepositDetail }>(`/deposits/${id}`, { signal })).deposit,
  });
}

// A write to one deposit. Every one answers with the whole deposit as it now is.
function useDepositWrite<TInput, T extends { deposit: DepositDetail }>(
  write: (input: TInput) => Promise<T>,
) {
  return useMoneyWrite(write, ({ deposit }) => [[depositKey(deposit.id), deposit]]);
}

export interface Deducted {
  deposit: DepositDetail;
  payment: PaymentListItem;
  created: boolean; // false: this requestId was used before, and this is that deduction
}

// The deposit pays (part of) an unpaid invoice.
export function useDeduct(id: string) {
  return useDepositWrite((body: { requestId: string; invoiceId: string; amountPaise: number }) =>
    apiFetch<Deducted>(`/deposits/${id}/deductions`, { method: 'POST', body }),
  );
}

export function useRefundDeposit(id: string) {
  return useDepositWrite((body: RefundBody) =>
    apiFetch<{ deposit: DepositDetail } & AskedRefund>(`/deposits/${id}/refunds`, {
      method: 'POST',
      body,
    }),
  );
}

// Undoes a refund the Owner had recorded themselves.
export function useReverseDepositRefund(id: string) {
  return useDepositWrite(({ refundId, reason }: { refundId: string; reason: string }) =>
    apiFetch<{ deposit: DepositDetail }>(`/deposits/${id}/refunds/${refundId}/reverse`, {
      method: 'POST',
      body: { reason },
    }),
  );
}

export function useSettleDeposit(id: string) {
  return useDepositWrite(() =>
    apiFetch<{ deposit: DepositDetail; warnings: Warning[] }>(`/deposits/${id}/settle`, {
      method: 'POST',
    }),
  );
}
