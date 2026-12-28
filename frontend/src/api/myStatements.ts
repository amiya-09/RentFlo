import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { usePagedList, type Page } from './common';
import type { CreditEntryType } from './credit';
import type { DepositEntryType, DepositOutcome } from './deposits';
import type { InvoiceType } from './invoices';
import type { MyLeaseRef } from './myLeases';
import type { PaymentMethod } from './payments';
import type { RefundMethod } from './refunds';
import type { DepositStatus } from './statuses';

// A lease's deposit and its credit, as the tenant portal shows them (ARCHITECTURE §5 "Deposits"),
// from the backend's myDeposits.service.ts and myCredit.service.ts.
//
// Never sort a statement by date. Its rows are in the order they were recorded, and the balance
// only adds up that way: a payment entered late has an earlier date than the row above it.

export interface Person {
  name: string;
  isMe: boolean;
}

export interface MyRefund {
  number: string; // RFD-…
  method: RefundMethod;
  reference: string | null; // only for the person who was paid
  payee: Person;
  undone: boolean;
  razorpay?: { state: 'ON_ITS_WAY' | 'SENT' | 'FAILED' };
}

interface MyEntry {
  id: string;
  amountPaise: number; // signed: + in, − out
  balanceAfterPaise: number;
  occurredOn: string; // YYYY-MM-DD
  refund: MyRefund | null;
}

export interface MyDepositEntry extends MyEntry {
  type: DepositEntryType;
  payment: {
    id: string;
    method: PaymentMethod;
    receiptNumber: string | null;
    payer: Person | null;
  } | null;
  invoice: {
    id: string | null; // null: of an earlier lease they weren't on
    number: string | null;
    type: InvoiceType;
    description: string | null;
    earlierLease: boolean;
  } | null;
  fromLease: { id: string; startDate: string } | null;
  toLease: { id: string; startDate: string } | null;
}

export interface MyDeposit extends MyLeaseRef {
  status: DepositStatus;
  requiredPaise: number;
  balancePaise: number; // held now
  toCollectPaise: number;
  unpaidInvoices: { id: string; number: string; balancePaise: number }[];
  creditBalancePaise: number;
  settledAt: string | null;
  outcome: DepositOutcome | null;
  statement: MyDepositEntry[]; // oldest first
}

export interface MyCreditEntry extends MyEntry {
  type: CreditEntryType;
  reason: string | null;
  creditNoteNumber: string | null;
  invoice: { id: string; number: string; type: InvoiceType } | null;
  payment: { id: string; method: PaymentMethod; payer: Person | null } | null;
}

// null: the lease has no deposit.
export function useMyDeposit(leaseId: string) {
  return useQuery({
    queryKey: ['my', 'deposits', leaseId],
    queryFn: async ({ signal }) =>
      (await apiFetch<{ deposit: MyDeposit | null }>(`/me/leases/${leaseId}/deposit`, { signal }))
        .deposit,
  });
}

// Newest first. Every page says the balance too.
export function useMyCredit(leaseId: string) {
  return usePagedList<MyCreditEntry, Page<MyCreditEntry> & { balancePaise: number }>(
    ['my', 'credit', leaseId],
    `/me/leases/${leaseId}/credit`,
  );
}
