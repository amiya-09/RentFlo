import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositStatus,
  DepositTransactionType,
  InvoiceStatus,
  InvoiceType,
  LeaseStatus,
  OutgoingPaymentMethod,
  PaymentMethod,
  PaymentStatus,
} from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';
import {
  flatSelect,
  leaseListInclude,
  toLeaseMembers,
  type LeaseMember,
} from '../leases/leases.views.js';
import type { readUnpaid } from './deposits.reads.js';
import {
  depositOutcome,
  depositTotals,
  planSettlement,
  type DepositOutcome,
  type DepositTotals,
} from './deposits.rules.js';
import {
  isUnfinished,
  razorpayInfoSelect,
  toRazorpayInfo,
  type RazorpayRefundInfo,
} from '../refunds/razorpayRefund.views.js';

// What the deposit list and the settlement screen show (piece 27b). One call gives the screen
// everything: what is held, what the lease owes with a proposed deduction for each invoice,
// what is due back, the statement, and which actions are possible.

const placeSelect = {
  id: true,
  status: true,
  moveOutDate: true,
  endedAt: true,
  depositPaise: true,
  creditBalancePaise: true,
  flat: flatSelect,
} satisfies Prisma.LeaseSelect;

export const depositListSelect = {
  id: true,
  status: true,
  balancePaise: true,
  settledAt: true,
  lease: {
    select: {
      ...placeSelect,
      tenants: { ...leaseListInclude.tenants, where: { role: 'PRIMARY' } },
    },
  },
} satisfies Prisma.DepositSelect;

// The other end of a transfer (piece 28): the lease this one renews, and the renewal that took
// over from it (at most one isn't CANCELLED, a partial unique index).
const chainLinkSelect = { id: true, startDate: true } satisfies Prisma.LeaseSelect;

export const depositDetailSelect = {
  ...depositListSelect,
  lease: {
    select: {
      ...placeSelect,
      tenants: leaseListInclude.tenants,
      previousLease: { select: chainLinkSelect },
      renewals: { where: { status: { not: 'CANCELLED' } }, select: chainLinkSelect },
    },
  },
  invoice: { select: { id: true, number: true, status: true } },
  transactions: {
    // Ids are UUIDv7 made under the Lease lock, so id order is the order they were written.
    orderBy: { id: 'asc' },
    select: {
      id: true,
      type: true,
      amountPaise: true,
      reason: true,
      number: true,
      refundMethod: true,
      reference: true,
      reversesId: true,
      reversedBy: { select: { id: true } },
      occurredOn: true,
      createdAt: true,
      payee: { select: { id: true, user: { select: { name: true } } } },
      payment: {
        select: {
          id: true,
          method: true,
          status: true,
          receiptNumber: true,
          invoice: { select: { id: true, number: true, type: true } },
        },
      },
      razorpayRefund: { select: razorpayInfoSelect }, // piece 38c
    },
  },
} satisfies Prisma.DepositSelect;

type DepositListRow = Prisma.DepositGetPayload<{ select: typeof depositListSelect }>;
type DepositDetailRow = Prisma.DepositGetPayload<{ select: typeof depositDetailSelect }>;
type UnpaidRow = Awaited<ReturnType<typeof readUnpaid>>[number];

export interface DepositListItem {
  id: string;
  status: DepositStatus;
  requiredPaise: number; // the lease's depositPaise
  balancePaise: number; // held now
  waitingCreditPaise: number; // lease credit not yet swept in (left by a CREDIT reversal)
  settledAt: Date | null;
  lease: { id: string; status: LeaseStatus; moveOutDate: string | null; endedAt: Date | null };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  primaryTenant: { id: string; name: string } | null;
}

// What the Owner can do, named after the endpoints. Worked out from the same plan the actions
// check against, so a button shown is a button that works.
export type DepositAction = 'DEDUCT' | 'REFUND' | 'SETTLE';
// REVERSE a DEDUCTION: POST /payments/:paymentId/reverse. A REFUND the Owner paid (piece 27c):
// POST /deposits/:id/refunds/:refundId/reverse. CHECK a refund through Razorpay that isn't
// finished (piece 38c): POST /razorpay-refunds/:razorpay.id/check.
export type DepositEntryAction = 'REVERSE' | 'CHECK';

// A lease of the renewal chain, for a link: "from the lease of 1 Nov 2025".
export interface ChainLeaseLink {
  id: string;
  startDate: string; // YYYY-MM-DD
}

export interface DepositEntryView {
  id: string;
  type: DepositTransactionType;
  amountPaise: number; // signed: + into the deposit, − out of it
  balanceAfterPaise: number;
  occurredOn: string; // YYYY-MM-DD
  createdAt: Date;
  reason: string | null;
  // The invoice a deduction paid, or whose payment collected the deposit
  invoice: { id: string; number: string; type: InvoiceType } | null;
  payment: {
    id: string;
    method: PaymentMethod;
    status: PaymentStatus;
    receiptNumber: string | null;
  } | null;
  // Refunds (piece 27c)
  number: string | null;
  refundMethod: OutgoingPaymentMethod | null;
  reference: string | null;
  payee: { id: string; name: string } | null;
  reversesId: string | null; // a REFUND_REVERSAL: the refund it undoes
  reversedById: string | null; // a REFUND: the row that undid it, if any
  // Only on a refund through Razorpay (piece 38c): where Razorpay stands with it. Left out on
  // every other row, rather than null, so the rows of piece 27c read exactly as they did.
  razorpay?: RazorpayRefundInfo;
  // Transfers (piece 28): a TRANSFER_IN came from the lease this one renews, a TRANSFER_OUT
  // went to its renewal. Null on every other row.
  fromLease: ChainLeaseLink | null;
  toLease: ChainLeaseLink | null;
  allowedActions: DepositEntryAction[];
}

export interface SettlementRow {
  invoiceId: string;
  number: string;
  type: InvoiceType;
  description: string | null; // its first line, e.g. "Repainting the bedroom"
  // Its lease: this deposit's own (current), or one it renews (piece 28c), whose debts the
  // final settlement covers too. Waiting credit only pays the current lease's.
  lease: ChainLeaseLink & { current: boolean };
  dueDate: string; // YYYY-MM-DD
  duePaise: number;
  fromCreditPaise: number; // waiting credit will pay this much first
  proposedPaise: number; // then the deposit should pay this much
}

export interface DepositDetail extends DepositListItem {
  tenants: LeaseMember[]; // primary first: who a refund can go to
  depositInvoice: { id: string; number: string; status: InvoiceStatus } | null;
  // While IN_SETTLEMENT only; null before the lease ends and once settled.
  settlement: {
    unpaid: SettlementRow[];
    unpaidPaise: number;
    refundDuePaise: number;
    shortfallPaise: number; // still owed once deposit and credit are used up
  } | null;
  totals: DepositTotals;
  outcome: DepositOutcome | null; // set once SETTLED
  statement: DepositEntryView[]; // oldest first
  allowedActions: DepositAction[];
}

export function toDepositListItem(row: DepositListRow | DepositDetailRow): DepositListItem {
  const { lease } = row;
  const { flat } = lease;
  const primary = lease.tenants.find((member) => member.role === 'PRIMARY');
  return {
    id: row.id,
    status: row.status,
    requiredPaise: lease.depositPaise,
    balancePaise: row.balancePaise,
    waitingCreditPaise: lease.creditBalancePaise,
    settledAt: row.settledAt,
    lease: {
      id: lease.id,
      status: lease.status,
      moveOutDate: lease.moveOutDate === null ? null : toDateOnly(lease.moveOutDate),
      endedAt: lease.endedAt,
    },
    flat: { id: flat.id, number: flat.number },
    floor: { id: flat.floor.id, number: flat.floor.number, label: flat.floor.label },
    building: { id: flat.floor.building.id, name: flat.floor.building.name },
    primaryTenant:
      primary === undefined ? null : { id: primary.tenant.id, name: primary.tenant.user.name },
  };
}

function toLink(lease: { id: string; startDate: Date } | null | undefined): ChainLeaseLink | null {
  return lease == null ? null : { id: lease.id, startDate: toDateOnly(lease.startDate) };
}

function toEntries(row: DepositDetailRow): DepositEntryView[] {
  const settling = row.status === 'IN_SETTLEMENT';
  const previous = toLink(row.lease.previousLease);
  const renewal = toLink(row.lease.renewals[0]);
  let balance = 0;
  return row.transactions.map((entry): DepositEntryView => {
    balance += entry.amountPaise;
    const { payment } = entry;
    // A refund through Razorpay is undone by the app, only when Razorpay reports it failed.
    const undoable =
      settling &&
      ((entry.type === 'DEDUCTION' && payment !== null && payment.status === 'SUCCEEDED') ||
        (entry.type === 'REFUND' && entry.reversedBy === null && entry.razorpayRefund === null));
    const actions: DepositEntryAction[] = undoable ? ['REVERSE'] : [];
    if (entry.razorpayRefund !== null && isUnfinished(entry.razorpayRefund.state)) {
      actions.push('CHECK');
    }
    return {
      id: entry.id,
      type: entry.type,
      amountPaise: entry.amountPaise,
      balanceAfterPaise: balance,
      occurredOn: toDateOnly(entry.occurredOn),
      createdAt: entry.createdAt,
      reason: entry.reason,
      invoice: payment?.invoice ?? null,
      payment:
        payment === null
          ? null
          : {
              id: payment.id,
              method: payment.method,
              status: payment.status,
              receiptNumber: payment.receiptNumber,
            },
      number: entry.number,
      refundMethod: entry.refundMethod,
      reference: entry.reference,
      payee: entry.payee === null ? null : { id: entry.payee.id, name: entry.payee.user.name },
      reversesId: entry.reversesId,
      reversedById: entry.reversedBy?.id ?? null,
      ...(entry.razorpayRefund === null ? {} : { razorpay: toRazorpayInfo(entry.razorpayRefund) }),
      fromLease: entry.type === 'TRANSFER_IN' ? previous : null,
      toLease: entry.type === 'TRANSFER_OUT' ? renewal : null,
      allowedActions: actions,
    };
  });
}

// `unpaid` is readUnpaid's result for this deposit's chain, read in the same snapshot.
export function toDepositDetail(row: DepositDetailRow, unpaid: UnpaidRow[]): DepositDetail {
  const item = toDepositListItem(row);
  const totals = depositTotals(row.transactions);
  const allowedActions: DepositAction[] = [];
  let settlement: DepositDetail['settlement'] = null;
  if (row.status === 'IN_SETTLEMENT') {
    const plan = planSettlement({
      balancePaise: row.balancePaise,
      waitingCreditPaise: item.waitingCreditPaise,
      unpaid,
    });
    settlement = {
      unpaid: unpaid.map((invoice, i): SettlementRow => {
        const proposal = plan.rows[i]!; // one row per unpaid invoice, in the same order
        return {
          invoiceId: invoice.id,
          number: invoice.number,
          type: invoice.type,
          description: invoice.description,
          lease: {
            id: invoice.lease.id,
            startDate: toDateOnly(invoice.lease.startDate),
            current: invoice.lease.current,
          },
          dueDate: toDateOnly(invoice.dueDate),
          duePaise: invoice.duePaise,
          fromCreditPaise: proposal.fromCreditPaise,
          proposedPaise: proposal.proposedPaise,
        };
      }),
      unpaidPaise: plan.unpaidPaise,
      refundDuePaise: plan.refundDuePaise,
      shortfallPaise: plan.shortfallPaise,
    };
    if (plan.rows.some((proposal) => proposal.proposedPaise > 0)) {
      allowedActions.push('DEDUCT');
    }
    if (plan.refundDuePaise > 0) {
      allowedActions.push('REFUND');
    }
    // Not while a refund through Razorpay may still fail and bring money back (piece 38c).
    const waiting = row.transactions.some(
      (entry) => entry.razorpayRefund !== null && isUnfinished(entry.razorpayRefund.state),
    );
    if (plan.canSettle && !waiting) {
      allowedActions.push('SETTLE');
    }
  }
  return {
    ...item,
    tenants: toLeaseMembers(row.lease.tenants),
    depositInvoice: row.invoice,
    settlement,
    totals,
    outcome: depositOutcome(row.status, totals),
    statement: toEntries(row),
    allowedActions,
  };
}
