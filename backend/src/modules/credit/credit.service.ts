import { Prisma } from '../../../generated/prisma/client.js';
import type {
  CreditTransactionType,
  OutgoingPaymentMethod,
  PaymentMethod,
} from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { pageWhere, toPage, type Page, type PageQuery } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import {
  isUnfinished,
  razorpayInfoSelect,
  toRazorpayInfo,
  type RazorpayRefundInfo,
} from '../refunds/razorpayRefund.views.js';
import { readBalancesAfter, readCreditBalance } from './credit.balance.js';

// GET /leases/:id/credit (piece 24): the lease's credit balance and its statement, newest
// first. Owner-only (the leases router's guard).

export interface CreditEntry {
  id: string;
  type: CreditTransactionType;
  amountPaise: number; // signed: + into credit, − out of it
  balanceAfterPaise: number; // the balance just after this row
  reason: string | null;
  occurredOn: string; // YYYY-MM-DD
  createdAt: Date;
  creditNoteNumber: string | null;
  // The invoice it's about: the one a credit note lowered, or the one the payment was on.
  invoice: { id: string; number: string } | null;
  payment: { id: string; method: PaymentMethod } | null;
  // A REFUND (piece 27c): who got the money and how. On a REFUND_REVERSAL, the refund it undid.
  refund: CreditRefundView | null;
  reversedById: string | null; // a REFUND: the row that undid it, if any
  // REVERSE a refund the Owner paid, not yet undone: POST /leases/:id/credit/refunds/:refundId/
  // reverse. CHECK a refund through Razorpay that isn't finished (piece 38c):
  // POST /razorpay-refunds/:refund.razorpay.id/check.
  allowedActions: ('REVERSE' | 'CHECK')[];
}

export interface CreditRefundView {
  id: string;
  number: string;
  method: OutgoingPaymentMethod;
  reference: string | null;
  payee: { id: string; name: string };
  // Only on a refund through Razorpay (piece 38c), so 27c's refunds read as they did.
  razorpay?: RazorpayRefundInfo;
}

export interface LeaseCredit extends Page<CreditEntry> {
  balancePaise: number;
}

const refundSelect = {
  id: true,
  number: true,
  refundMethod: true,
  reference: true,
  payee: { select: { id: true, user: { select: { name: true } } } },
  razorpayRefund: { select: razorpayInfoSelect },
} satisfies Prisma.CreditTransactionSelect;

type RefundRow = Prisma.CreditTransactionGetPayload<{ select: typeof refundSelect }>;

// null unless it's a REFUND, whose number, method and payee are always set (CHECK).
function toRefundView(row: RefundRow & { type: CreditTransactionType }): CreditRefundView | null {
  if (row.type !== 'REFUND' || row.payee === null) {
    return null;
  }
  return {
    id: row.id,
    number: row.number!,
    method: row.refundMethod!,
    reference: row.reference,
    payee: { id: row.payee.id, name: row.payee.user.name },
    ...(row.razorpayRefund === null ? {} : { razorpay: toRazorpayInfo(row.razorpayRefund) }),
  };
}

function actionsOf(row: RefundRow & { type: CreditTransactionType; reversedBy: unknown }) {
  const actions: CreditEntry['allowedActions'] = [];
  if (row.type !== 'REFUND') {
    return actions;
  }
  if (row.razorpayRefund === null) {
    if (row.reversedBy === null) {
      actions.push('REVERSE');
    }
  } else if (isUnfinished(row.razorpayRefund.state)) {
    actions.push('CHECK'); // undone by the app, only when Razorpay reports it failed
  }
  return actions;
}

const entryInclude = {
  invoice: { select: { id: true, number: true } },
  payee: refundSelect.payee,
  razorpayRefund: refundSelect.razorpayRefund,
  reverses: { select: { ...refundSelect, type: true } },
  reversedBy: { select: { id: true } },
  payment: {
    select: { id: true, method: true, invoice: { select: { id: true, number: true } } },
  },
} satisfies Prisma.CreditTransactionInclude;

// Ledger ids are UUIDv7 made under the Lease lock, so id order is the order the rows were
// written, also within one millisecond (a credit note, then its applications).
export async function getLeaseCredit(leaseId: string, query: PageQuery): Promise<LeaseCredit> {
  // REPEATABLE READ: all three reads see one snapshot. At the default READ COMMITTED each
  // statement sees the latest commits, so a credit note landing between them would leave the
  // balances on the page not adding up.
  return prisma.$transaction(
    async (tx) => {
      const balancePaise = await readCreditBalance(tx, leaseId);
      if (balancePaise === null) {
        throw notFound('Lease');
      }
      const rows = await tx.creditTransaction.findMany({
        where: { leaseId, ...pageWhere(query.cursor, 'desc') },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        include: entryInclude,
      });
      const page = toPage(rows, query.limit);

      const balances = await readBalancesAfter(tx, leaseId, balancePaise, page.items);
      const items = page.items.map((row, i): CreditEntry => ({
        id: row.id,
        type: row.type,
        amountPaise: row.amountPaise,
        balanceAfterPaise: balances[i]!, // one per row, in the same order
        reason: row.reason,
        occurredOn: toDateOnly(row.occurredOn),
        createdAt: row.createdAt,
        creditNoteNumber: row.type === 'CREDIT_NOTE' ? row.number : null,
        invoice: row.invoice ?? row.payment?.invoice ?? null,
        payment: row.payment === null ? null : { id: row.payment.id, method: row.payment.method },
        refund: row.reverses === null ? toRefundView(row) : toRefundView(row.reverses),
        reversedById: row.reversedBy?.id ?? null,
        allowedActions: actionsOf(row),
      }));
      return { balancePaise, items, nextCursor: page.nextCursor };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
