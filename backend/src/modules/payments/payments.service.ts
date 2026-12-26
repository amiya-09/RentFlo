import type { Prisma } from '../../../generated/prisma/client.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { INTERNAL_METHODS } from './payments.rules.js';
import type { ListPaymentsQuery } from './payments.schemas.js';
import { paymentListSelect, toPaymentListItem, type PaymentListItem } from './payments.views.js';

// The payment reads (piece 25b). Recording one is payments.record.ts. Owner-only (router guard).

function internalWhere(internal: boolean): Prisma.PaymentWhereInput {
  const isInternal = { method: { in: [...INTERNAL_METHODS] } };
  return internal ? isInternal : { NOT: isInternal };
}

// hasOpenCaptureProblem (payments.rules.ts) as a database filter.
export const openCaptureProblem = {
  captureProblem: { not: null },
  captureResolvedAt: null,
} satisfies Prisma.PaymentWhereInput;

// isLateCapture (payments.views.ts) as a database filter. `prisma.payment.fields.x` stands for
// the column itself, so this compares two columns of one row: "amountPaise" > "appliedPaise".
const lateCapture = {
  method: 'RAZORPAY',
  status: 'SUCCEEDED',
  amountPaise: { gt: prisma.payment.fields.appliedPaise },
} satisfies Prisma.PaymentWhereInput;

function flagWhere(
  wanted: boolean | undefined,
  where: Prisma.PaymentWhereInput,
): Prisma.PaymentWhereInput {
  if (wanted === undefined) {
    return {};
  }
  return wanted ? where : { NOT: where };
}

// GET /payments' filters as one `where`, which the dashboard's count uses too (piece 50).
export function paymentWhere(
  query: Omit<ListPaymentsQuery, 'limit' | 'cursor'>,
): Prisma.PaymentWhereInput {
  return {
    AND: [
      // paidOn is a calendar date, so both ends are plain comparisons. Payments that
      // haven't arrived have none, so a date filter leaves them out.
      query.from === undefined ? {} : { paidOn: { gte: query.from } },
      query.to === undefined ? {} : { paidOn: { lte: query.to } },
      query.method === undefined ? {} : { method: query.method },
      query.status === undefined ? {} : { status: query.status },
      query.payerTenantId === undefined ? {} : { paidByTenantId: query.payerTenantId },
      query.leaseId === undefined ? {} : { invoice: { leaseId: query.leaseId } },
      query.buildingId === undefined
        ? {}
        : { invoice: { lease: { flat: { floor: { buildingId: query.buildingId } } } } },
      query.internal === undefined ? {} : internalWhere(query.internal),
      flagWhere(query.captureProblem, openCaptureProblem),
      flagWhere(query.lateCapture, lateCapture),
    ],
  };
}

// Newest recorded first (ARCHITECTURE §1 Pagination): the Owner opens it to see the money
// that just came in. By id, not paidOn, so a backdated entry shows where it was recorded.
export async function listPayments(query: ListPaymentsQuery): Promise<Page<PaymentListItem>> {
  const rows = await prisma.payment.findMany({
    where: { AND: [paymentWhere(query), pageWhere(query.cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: paymentListSelect,
  });
  const page = toPage(rows, query.limit);
  return { items: page.items.map(toPaymentListItem), nextCursor: page.nextCursor };
}

export async function getPaymentItem(id: string): Promise<PaymentListItem> {
  const row = await prisma.payment.findUniqueOrThrow({ where: { id }, select: paymentListSelect });
  return toPaymentListItem(row);
}

// The lease page shows the latest few; "see all" is GET /payments?leaseId=.
export const LEASE_PAGE_PAYMENTS = 12;

export async function leasePayments(leaseId: string): Promise<PaymentListItem[]> {
  const rows = await prisma.payment.findMany({
    where: { invoice: { leaseId } },
    orderBy: { id: 'desc' },
    take: LEASE_PAGE_PAYMENTS,
    select: paymentListSelect,
  });
  return rows.map(toPaymentListItem);
}
