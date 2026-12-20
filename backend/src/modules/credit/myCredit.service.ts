import { Prisma } from '../../../generated/prisma/client.js';
import type {
  CreditTransactionType,
  InvoiceType,
  PaymentMethod,
} from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { pageWhere, toPage, type Page, type PageQuery } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { readMyLeases } from '../leases/myLeases.reads.js';
import { myRefundSelect, toMyRefund, type MyRefundView } from '../refunds/myRefunds.js';
import { readBalancesAfter } from './credit.balance.js';

// The tenant portal's lease credit (GET /me/leases/:id/credit; piece 37): the balance and the
// statement, newest first. Every member of the lease sees the same, except isMe and a refund's
// reference. Credit never leaves its lease, so every invoice and payment here is one the tenant
// can open.

const invoiceSelect = { select: { id: true, number: true, type: true } };

const myEntrySelect = {
  id: true,
  type: true,
  amountPaise: true,
  occurredOn: true,
  reason: true, // sent on two types only: see tenantReason
  invoice: invoiceSelect,
  payment: {
    select: {
      id: true,
      method: true,
      paidByTenantId: true, // never sent: only for isMe
      paidBy: { select: { user: { select: { name: true } } } },
      invoice: invoiceSelect,
    },
  },
  ...myRefundSelect,
  reverses: { select: myRefundSelect },
  reversedBy: { select: { id: true } },
} satisfies Prisma.CreditTransactionSelect;

type MyEntryRow = Prisma.CreditTransactionGetPayload<{ select: typeof myEntrySelect }>;

export interface MyCreditEntry {
  id: string;
  type: CreditTransactionType;
  amountPaise: number; // signed: + into credit, − out of it
  balanceAfterPaise: number;
  occurredOn: string; // YYYY-MM-DD, the day it happened; rows are in the order they were recorded
  reason: string | null;
  creditNoteNumber: string | null;
  // The one a credit note lowered, or the one the payment was on
  invoice: { id: string; number: string; type: InvoiceType } | null;
  payment: {
    id: string;
    method: PaymentMethod;
    payer: { name: string; isMe: boolean } | null; // null when the credit itself paid
  } | null;
  refund: MyRefundView | null; // on a REFUND, and on the REFUND_REVERSAL that undid it
}

export interface MyCredit extends Page<MyCreditEntry> {
  balancePaise: number;
}

// Only where the text is meant for the tenant: a credit note's explains their bill, and a
// TRANSFER_IN's is written by the app and tells carried-over credit from a lowered deposit
// (credit.transfer.ts). Every other reason is the Owner's note on a correction.
function tenantReason({ type, reason }: MyEntryRow): string | null {
  return type === 'CREDIT_NOTE' || type === 'TRANSFER_IN' ? reason : null;
}

function toRefund(row: MyEntryRow, tenantId: string): MyRefundView | null {
  if (row.type === 'REFUND') {
    return toMyRefund(row, tenantId, row.reversedBy !== null);
  }
  return row.reverses === null ? null : toMyRefund(row.reverses, tenantId, true);
}

// Explicit copies, like the other views, so a new column never leaks by accident.
function toEntry(row: MyEntryRow, balanceAfterPaise: number, tenantId: string): MyCreditEntry {
  const { payment } = row;
  const invoice = row.invoice ?? payment?.invoice ?? null;
  return {
    id: row.id,
    type: row.type,
    amountPaise: row.amountPaise,
    balanceAfterPaise,
    occurredOn: toDateOnly(row.occurredOn),
    reason: tenantReason(row),
    creditNoteNumber: row.type === 'CREDIT_NOTE' ? row.number : null,
    invoice:
      invoice === null ? null : { id: invoice.id, number: invoice.number, type: invoice.type },
    payment:
      payment === null
        ? null
        : {
            id: payment.id,
            method: payment.method,
            payer:
              payment.paidBy === null
                ? null
                : {
                    name: payment.paidBy.user.name,
                    isMe: payment.paidByTenantId === tenantId,
                  },
          },
    refund: toRefund(row, tenantId),
  };
}

// 404 unless this tenant is on the lease and may see it. REPEATABLE READ, like the Owner's
// (credit.service.ts): the balance and the rows come from one snapshot, so they add up.
export async function getMyCredit(
  tenantId: string,
  leaseId: string,
  query: PageQuery,
): Promise<MyCredit> {
  return prisma.$transaction(
    async (tx) => {
      const mine = (await readMyLeases(tx, tenantId)).get(leaseId);
      if (mine === undefined) {
        throw notFound('Lease');
      }
      const balancePaise = mine.creditBalancePaise;
      const rows = await tx.creditTransaction.findMany({
        where: { leaseId, ...pageWhere(query.cursor, 'desc') },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        select: myEntrySelect,
      });
      const page = toPage(rows, query.limit);
      const balances = await readBalancesAfter(tx, leaseId, balancePaise, page.items);
      return {
        balancePaise,
        items: page.items.map((row, i) => toEntry(row, balances[i]!, tenantId)),
        nextCursor: page.nextCursor,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
