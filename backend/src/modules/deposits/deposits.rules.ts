import type { DepositStatus, DepositTransactionType } from '../../../generated/prisma/enums.js';

// The settlement rules as pure values and functions (no database), shared by the settlement
// screen and the actions it offers, so the two can't disagree. ARCHITECTURE §2.7, §3.4.

// An unpaid invoice of the lease or of a lease it renews (piece 28c), as the settlement sees
// it. Callers pass them oldest first (due date, then id): the order lease credit pays in.
export interface UnpaidInvoice {
  id: string;
  duePaise: number; // total − paid: what the tenants still owe on it
  availablePaise: number; // what a payment can still put on it: due − online orders in progress
  lease: { current: boolean }; // false: an invoice of a lease this one renews
}

export interface SettlementInput {
  balancePaise: number; // in the deposit now
  waitingCreditPaise: number; // on the deposit's lease, not yet swept (left by a CREDIT reversal)
  unpaid: readonly UnpaidInvoice[];
}

export interface ProposedDeduction {
  invoiceId: string;
  fromCreditPaise: number; // what the waiting credit will pay on it first
  proposedPaise: number; // then what the deposit should pay
}

export interface SettlementPlan {
  rows: ProposedDeduction[];
  unpaidPaise: number; // Σ due
  refundDuePaise: number; // what's left for the tenants once everything owed is paid
  shortfallPaise: number; // what they still owe once deposit and credit are used up
  canSettle: boolean; // settle would succeed: nothing held, and nothing the credit leaves over
}

// What every settlement action does first is apply the waiting credit (applyLeaseCredit), so
// the plan does too, in the same two steps:
//   1. Credit pays the deposit's own lease's invoices, oldest first. Credit never crosses
//      leases, so it skips the older leases' invoices (piece 28c).
//   2. What credit is left joins the deposit (the sweep), and the deposit pays what's left of
//      every invoice, oldest first, the older leases' included.
//
//   held ₹60,000, owed ₹10,000 rent + ₹4,000 painting → deduct both, refund ₹46,000
//   held ₹10,000, the same                            → deduct ₹10,000 rent, ₹4,000 still owed
export function planSettlement({
  balancePaise,
  waitingCreditPaise,
  unpaid,
}: SettlementInput): SettlementPlan {
  let credit = waitingCreditPaise;
  const fromCredit = unpaid.map((invoice) => {
    const paise = invoice.lease.current ? Math.min(credit, invoice.availablePaise) : 0;
    credit -= paise;
    return paise;
  });
  let deposit = balancePaise + credit; // the credit left over is swept in
  const rows = unpaid.map((invoice, i): ProposedDeduction => {
    const fromCreditPaise = fromCredit[i]!; // one entry per invoice, in the same order
    const proposedPaise = Math.min(deposit, invoice.availablePaise - fromCreditPaise);
    deposit -= proposedPaise;
    return { invoiceId: invoice.id, fromCreditPaise, proposedPaise };
  });
  const unpaidPaise = unpaid.reduce((sum, invoice) => sum + invoice.duePaise, 0);
  const coverPaise = balancePaise + waitingCreditPaise;
  return {
    rows,
    unpaidPaise,
    // By what's due, not what's available: an online order in progress may still fail, and
    // then that money is owed after all.
    refundDuePaise: Math.max(0, coverPaise - unpaidPaise),
    shortfallPaise: Math.max(0, unpaidPaise - coverPaise),
    // Settling applies the credit and then needs a balance of ₹0. Credit the invoices can't
    // take would be swept into the deposit, so it has to be deducted or refunded first.
    canSettle: balancePaise === 0 && credit === 0,
  };
}

// ── Signs ──

// Which way each ledger type moves the deposit: +1 into it, −1 out of it. The writers in
// deposits.ledger.ts take a positive amount and sign it from here, so a row can't be stored
// with the wrong sign by a caller's mistake. A test compares this table with the database's
// sign CHECK, so the two can't drift apart.
//
// `1 | -1` is a union of numeric literal types: a number can be a type, as a string can
// ('PENDING' | 'HELD'). With `satisfies Record<…>`, every ledger type must be listed with
// exactly 1 or -1: a new type doesn't compile until someone decides its sign, and a 2 or a
// 0 is refused too.
export const DEPOSIT_SIGN = {
  COLLECTION: 1,
  REVERSAL: -1,
  TRANSFER_IN: 1,
  TRANSFER_OUT: -1,
  CREDIT_TRANSFER: 1,
  CREDIT_RETURN: -1,
  DEDUCTION: -1,
  DEDUCTION_REVERSAL: 1,
  RENT_ADJUSTMENT: -1, // retired; a CHECK refuses it
  REFUND: -1,
  REFUND_REVERSAL: 1,
  RELEASE: -1,
} as const satisfies Record<DepositTransactionType, 1 | -1>;

// ── The statement's totals ──

export type DepositTotal =
  | 'collectedPaise' // paid on the deposit invoice, less reversals
  | 'transferredPaise' // brought from or moved to a renewal (piece 28)
  | 'creditPaise' // unused lease credit swept in at move-out, less any returned
  | 'deductedPaise' // used to pay the lease's invoices, less what was undone
  | 'refundedPaise' // returned to the tenants, less what was undone
  | 'releasedPaise'; // held above a lowered required amount, moved to the lease's credit (28e)

// Which total each ledger type counts towards. A Record over the enum, so a ledger type added
// later doesn't compile until someone decides where it belongs.
export const DEPOSIT_TOTAL_OF = {
  COLLECTION: 'collectedPaise',
  REVERSAL: 'collectedPaise',
  TRANSFER_IN: 'transferredPaise',
  TRANSFER_OUT: 'transferredPaise',
  CREDIT_TRANSFER: 'creditPaise',
  CREDIT_RETURN: 'creditPaise',
  DEDUCTION: 'deductedPaise',
  DEDUCTION_REVERSAL: 'deductedPaise',
  RENT_ADJUSTMENT: 'deductedPaise', // retired; a CHECK refuses it
  REFUND: 'refundedPaise',
  REFUND_REVERSAL: 'refundedPaise',
  RELEASE: 'releasedPaise',
} as const satisfies Record<DepositTransactionType, DepositTotal>;

// Every total as a positive amount: money in for the first three, money out for the last three.
export type DepositTotals = Record<DepositTotal, number>;

// Money leaving the deposit is stored negative; the statement shows it as an amount deducted.
const OUTGOING: readonly DepositTotal[] = ['deductedPaise', 'refundedPaise', 'releasedPaise'];

export function depositTotals(
  rows: readonly { type: DepositTransactionType; amountPaise: number }[],
): DepositTotals {
  const totals: DepositTotals = {
    collectedPaise: 0,
    transferredPaise: 0,
    creditPaise: 0,
    deductedPaise: 0,
    refundedPaise: 0,
    releasedPaise: 0,
  };
  for (const row of rows) {
    const total = DEPOSIT_TOTAL_OF[row.type];
    totals[total] += OUTGOING.includes(total) ? -row.amountPaise : row.amountPaise;
  }
  return totals;
}

// How a finished settlement turned out (SPEC rule 5: derived from the ledger, not stored).
export type DepositOutcome =
  | 'FULLY_REFUNDED' // all of it went back
  | 'PARTIALLY_REFUNDED' // some paid what the tenants owed, the rest went back
  | 'FORFEITED' // all of it paid what they owed
  | 'TRANSFERRED' // carried over to a renewal (piece 28)
  | 'NOTHING_HELD'; // there was nothing to settle

export function depositOutcome(
  status: DepositStatus,
  totals: DepositTotals,
): DepositOutcome | null {
  if (status !== 'SETTLED') {
    return null;
  }
  if (totals.transferredPaise < 0) {
    return 'TRANSFERRED';
  }
  const { deductedPaise, refundedPaise } = totals;
  if (refundedPaise > 0) {
    return deductedPaise > 0 ? 'PARTIALLY_REFUNDED' : 'FULLY_REFUNDED';
  }
  return deductedPaise > 0 ? 'FORFEITED' : 'NOTHING_HELD';
}
