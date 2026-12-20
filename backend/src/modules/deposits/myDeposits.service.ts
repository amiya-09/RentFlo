import { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositStatus,
  DepositTransactionType,
  InvoiceType,
  PaymentMethod,
} from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { readMyLeases, type MyLeaseRead } from '../leases/myLeases.reads.js';
import { myLeaseRefSelect, toMyLeaseRef, type MyLeaseRef } from '../leases/myLeases.service.js';
import { myRefundSelect, toMyRefund, type MyRefundView } from '../refunds/myRefunds.js';
import {
  depositOutcome,
  depositTotals,
  type DepositOutcome,
  type DepositTotals,
} from './deposits.rules.js';

// The tenant portal's deposit (GET /me/leases/:id/deposit; piece 37). Every member of the lease
// sees the same statement (SPEC rule 9), except isMe, a refund's reference, and details of
// leases they aren't on. The tenant id comes from the token, never from the request.

// Not the Owner's select with fields taken out: what isn't read can't leak. Not read: `reason`,
// which on this ledger is always the Owner's own note. Read but never sent: paidByTenantId and
// payeeTenantId (for isMe), leaseId and the two ends of the chain (for the links).
const myDepositSelect = {
  ...myLeaseRefSelect.select,
  depositPaise: true,
  previousLeaseId: true,
  // At most one renewal isn't CANCELLED (a partial unique index).
  renewals: { where: { status: { not: 'CANCELLED' } }, select: { id: true } },
  invoices: {
    where: { type: 'DEPOSIT', status: { in: [...UNPAID_INVOICE_STATUSES] } },
    select: { id: true, number: true, totalPaise: true, paidPaise: true },
    orderBy: { id: 'asc' },
  },
  deposit: {
    select: {
      status: true,
      balancePaise: true,
      settledAt: true,
      transactions: {
        // Ids are UUIDv7 made under the Lease lock, so id order is the order they were written.
        orderBy: { id: 'asc' },
        select: {
          id: true,
          type: true,
          amountPaise: true,
          occurredOn: true,
          ...myRefundSelect,
          reverses: { select: myRefundSelect },
          reversedBy: { select: { id: true } },
          payment: {
            select: {
              id: true,
              method: true,
              receiptNumber: true,
              paidByTenantId: true,
              paidBy: { select: { user: { select: { name: true } } } },
              invoice: {
                select: {
                  id: true,
                  number: true,
                  type: true,
                  leaseId: true,
                  lines: { select: { description: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.LeaseSelect;

type MyDepositRow = Prisma.LeaseGetPayload<{ select: typeof myDepositSelect }>;
type MyEntryRow = NonNullable<MyDepositRow['deposit']>['transactions'][number];

export interface MyLeaseLink {
  id: string;
  startDate: string; // YYYY-MM-DD
}

export interface MyDepositEntry {
  id: string;
  type: DepositTransactionType;
  amountPaise: number; // signed: + into the deposit, − out of it
  balanceAfterPaise: number;
  occurredOn: string; // YYYY-MM-DD, the day it happened; rows are in the order they were recorded
  // The payment behind money that came in, or that was undone. Null on a deduction.
  payment: {
    id: string;
    method: PaymentMethod;
    receiptNumber: string | null;
    payer: { name: string; isMe: boolean } | null; // null when lease credit paid
  } | null;
  // What a deduction paid. A renewal's deposit also pays the leases before it (piece 28c): to
  // somebody who wasn't on that lease, only what kind of invoice it was.
  invoice: {
    id: string | null;
    number: string | null;
    type: InvoiceType;
    description: string | null; // its first line, e.g. "Repainting the bedroom"
    earlierLease: boolean;
  } | null;
  refund: MyRefundView | null; // on a REFUND, and on the REFUND_REVERSAL that undid it
  // The other end of a transfer, if I'm on that lease too
  fromLease: MyLeaseLink | null;
  toLease: MyLeaseLink | null;
}

export interface MyDeposit extends MyLeaseRef {
  status: DepositStatus;
  requiredPaise: number; // 0 on a deposit made at move-out only to settle leftover credit
  balancePaise: number; // held now
  toCollectPaise: number; // still to pay; 0 once it's all in, or no longer collected
  unpaidInvoices: { id: string; number: string; balancePaise: number }[]; // where to pay that
  creditBalancePaise: number; // the lease's unused credit
  settledAt: Date | null;
  outcome: DepositOutcome | null; // set once SETTLED
  totals: DepositTotals;
  statement: MyDepositEntry[]; // oldest first
}

// What every row of one statement needs to know about the person reading it.
interface Viewer {
  tenantId: string;
  leaseId: string;
  myLeases: Map<string, MyLeaseRead>;
}

function toLink(leaseId: string | null | undefined, { myLeases }: Viewer): MyLeaseLink | null {
  const lease = leaseId == null ? undefined : myLeases.get(leaseId);
  return lease === undefined ? null : { id: lease.id, startDate: toDateOnly(lease.startDate) };
}

function isDeduction(type: DepositTransactionType): boolean {
  return type === 'DEDUCTION' || type === 'DEDUCTION_REVERSAL';
}

function toPayment({ type, payment }: MyEntryRow, viewer: Viewer): MyDepositEntry['payment'] {
  if (payment === null || isDeduction(type)) {
    return null;
  }
  const { id, method, receiptNumber, paidBy, paidByTenantId } = payment;
  const isMe = paidByTenantId === viewer.tenantId;
  return {
    id,
    method,
    receiptNumber,
    payer: paidBy === null ? null : { name: paidBy.user.name, isMe },
  };
}

function toInvoice({ type, payment }: MyEntryRow, viewer: Viewer): MyDepositEntry['invoice'] {
  if (payment === null || !isDeduction(type)) {
    return null;
  }
  const { invoice } = payment;
  const mine = viewer.myLeases.has(invoice.leaseId);
  return {
    id: mine ? invoice.id : null,
    number: mine ? invoice.number : null,
    type: invoice.type,
    description: mine ? (invoice.lines[0]?.description ?? null) : null,
    earlierLease: invoice.leaseId !== viewer.leaseId,
  };
}

function toRefund(row: MyEntryRow, { tenantId }: Viewer): MyRefundView | null {
  if (row.type === 'REFUND') {
    return toMyRefund(row, tenantId, row.reversedBy !== null);
  }
  return row.reverses === null ? null : toMyRefund(row.reverses, tenantId, true);
}

function toStatement(lease: MyDepositRow, rows: MyEntryRow[], viewer: Viewer): MyDepositEntry[] {
  let balance = 0;
  return rows.map((row): MyDepositEntry => {
    balance += row.amountPaise;
    return {
      id: row.id,
      type: row.type,
      amountPaise: row.amountPaise,
      balanceAfterPaise: balance,
      occurredOn: toDateOnly(row.occurredOn),
      payment: toPayment(row, viewer),
      invoice: toInvoice(row, viewer),
      refund: toRefund(row, viewer),
      fromLease: row.type === 'TRANSFER_IN' ? toLink(lease.previousLeaseId, viewer) : null,
      toLease: row.type === 'TRANSFER_OUT' ? toLink(lease.renewals[0]?.id, viewer) : null,
    };
  });
}

// null: the lease has no deposit. 404 unless this tenant is on the lease and may see it.
//
// REPEATABLE READ, like the Owner's: every read sees one snapshot. Even one Prisma call sends a
// SQL statement per table, and at READ COMMITTED each sees the latest commits: `end` moving
// credit into the deposit between two of them would show the same money twice.
export async function getMyDeposit(tenantId: string, leaseId: string): Promise<MyDeposit | null> {
  return prisma.$transaction(
    async (tx) => {
      const myLeases = await readMyLeases(tx, tenantId);
      const mine = myLeases.get(leaseId);
      if (mine === undefined) {
        throw notFound('Lease');
      }
      const lease = await tx.lease.findUniqueOrThrow({
        where: { id: leaseId },
        select: myDepositSelect,
      });
      const { deposit } = lease;
      if (deposit === null) {
        return null;
      }
      const { status, balancePaise } = deposit;
      const totals = depositTotals(deposit.transactions);
      return {
        status,
        requiredPaise: lease.depositPaise,
        balancePaise,
        toCollectPaise: status === 'PENDING' ? Math.max(0, lease.depositPaise - balancePaise) : 0,
        unpaidInvoices: lease.invoices.map(({ id, number, totalPaise, paidPaise }) => ({
          id,
          number,
          balancePaise: totalPaise - paidPaise,
        })),
        creditBalancePaise: mine.creditBalancePaise,
        settledAt: deposit.settledAt,
        outcome: depositOutcome(status, totals),
        totals,
        ...toMyLeaseRef(lease),
        statement: toStatement(lease, deposit.transactions, { tenantId, leaseId, myLeases }),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
