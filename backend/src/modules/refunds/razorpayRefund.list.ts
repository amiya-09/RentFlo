import type { Prisma } from '../../../generated/prisma/client.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { flatSelect } from '../leases/leases.views.js';
import {
  isUnfinished,
  razorpayInfoSelect,
  toRazorpayInfo,
  UNFINISHED_STATES,
  type RazorpayRefundInfo,
} from './razorpayRefund.views.js';
import type { ListRazorpayRefundsQuery } from './refunds.schemas.js';

// GET /razorpay-refunds (piece 50): every refund through Razorpay in one list. Until now each was
// only on its own statement or payment, so an unfinished one of a lease's credit was easy to miss.

const leaseSelect = { id: true, flat: flatSelect } satisfies Prisma.LeaseSelect;

const refundListSelect = {
  ...razorpayInfoSelect,
  amountPaise: true,
  requestedAt: true,
  processedAt: true,
  failedAt: true,
  depositRefund: {
    select: {
      number: true,
      deposit: { select: { id: true, lease: { select: leaseSelect } } },
    },
  },
  creditRefund: {
    select: { number: true, lease: { select: leaseSelect } },
  },
  payment: {
    select: {
      paidBy: { select: { id: true, user: { select: { name: true } } } },
      invoice: { select: { id: true, number: true, lease: { select: leaseSelect } } },
    },
  },
} satisfies Prisma.RazorpayRefundSelect;

type RefundListRow = Prisma.RazorpayRefundGetPayload<{ select: typeof refundListSelect }>;

export interface RazorpayRefundListItem extends RazorpayRefundInfo {
  kind: 'DEPOSIT' | 'CREDIT' | 'CAPTURE_PROBLEM'; // what it gives back
  number: string | null; // RFD-…; null for a capture problem (no money left our books)
  amountPaise: number;
  requestedAt: Date;
  processedAt: Date | null;
  failedAt: Date | null;
  payee: { id: string; name: string } | null; // whoever made the payment it goes back through
  depositId: string | null; // a deposit's refund: its page
  // The lease the refund is on. A renewed lease's deposit can go back through a payment of the
  // lease before it, so this isn't always the payment's lease.
  lease: { id: string };
  flat: { id: string; number: string };
  building: { id: string; name: string };
  invoice: { id: string; number: string }; // what the online payment it goes back through was for
  allowedActions: 'CHECK'[]; // only while it isn't finished
}

function toItem(row: RefundListRow): RazorpayRefundListItem {
  const { depositRefund, creditRefund, payment } = row;
  const lease = depositRefund?.deposit.lease ?? creditRefund?.lease ?? payment.invoice.lease;
  const payee = payment.paidBy;
  return {
    ...toRazorpayInfo(row),
    kind: depositRefund !== null ? 'DEPOSIT' : creditRefund !== null ? 'CREDIT' : 'CAPTURE_PROBLEM',
    number: depositRefund?.number ?? creditRefund?.number ?? null,
    amountPaise: row.amountPaise,
    requestedAt: row.requestedAt,
    processedAt: row.processedAt,
    failedAt: row.failedAt,
    payee: payee === null ? null : { id: payee.id, name: payee.user.name },
    depositId: depositRefund?.deposit.id ?? null,
    lease: { id: lease.id },
    flat: { id: lease.flat.id, number: lease.flat.number },
    building: { id: lease.flat.floor.building.id, name: lease.flat.floor.building.name },
    invoice: { id: payment.invoice.id, number: payment.invoice.number },
    allowedActions: isUnfinished(row.state) ? ['CHECK'] : [],
  };
}

// The list's filter, also what the dashboard counts by.
export function refundWhere({
  unfinished,
}: Pick<ListRazorpayRefundsQuery, 'unfinished'>): Prisma.RazorpayRefundWhereInput {
  if (unfinished === undefined) {
    return {};
  }
  const states = [...UNFINISHED_STATES];
  return { state: unfinished ? { in: states } : { notIn: states } };
}

// Newest first, like the payments list.
export async function listRazorpayRefunds(
  query: ListRazorpayRefundsQuery,
): Promise<Page<RazorpayRefundListItem>> {
  const rows = await prisma.razorpayRefund.findMany({
    where: { AND: [refundWhere(query), pageWhere(query.cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: refundListSelect,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toItem), nextCursor: page.nextCursor };
}
