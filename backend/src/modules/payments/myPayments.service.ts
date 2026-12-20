import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  InvoiceStatus,
  InvoiceType,
  PaymentMethod,
  PaymentStatus,
} from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import {
  myLeaseRefSelect,
  myLeaseWhere,
  toMyLeaseRef,
  type MyLeaseRef,
} from '../leases/myLeases.service.js';
import { hasOpenCaptureProblem, tenantReference } from './payments.rules.js';
import type { ListMyPaymentsQuery } from './payments.schemas.js';

// The tenant portal's payments (GET /me/payments, /me/payments/:id; piece 33). Access follows
// the lease, not the payer: every member sees every payment on it (SPEC rule 9). The tenant id
// comes from the token (requireActiveTenant), never from the request.

// Read but never sent: paidByTenantId (only to work out isMe); captureProblem and
// captureResolvedAt (only to work out the status). Not read at all: reversalReason and
// captureResolutionNote, the Owner's own notes, which may name another tenant; and the
// Razorpay ids.
export const myPaymentSelect = {
  id: true,
  method: true,
  status: true,
  amountPaise: true,
  appliedPaise: true,
  paidOn: true,
  receiptNumber: true,
  reference: true,
  reversedAt: true,
  failureReason: true,
  captureProblem: true,
  captureResolvedAt: true,
  createdAt: true,
  paidByTenantId: true,
  paidBy: { select: { user: { select: { name: true } } } },
} satisfies Prisma.PaymentSelect;

const myPaymentListSelect = {
  ...myPaymentSelect,
  invoice: {
    select: { id: true, number: true, type: true, status: true, lease: myLeaseRefSelect },
  },
} satisfies Prisma.PaymentSelect;

type MyPaymentRow = Prisma.PaymentGetPayload<{ select: typeof myPaymentSelect }>;
type MyPaymentListRow = Prisma.PaymentGetPayload<{ select: typeof myPaymentListSelect }>;

// The stored statuses plus one that exists only in the portal. NEEDS_CHECK: Razorpay took money
// that doesn't match the payment, so it wasn't applied and the Owner must look. It's stored as
// FAILED, but a tenant who reads "failed" pays again, and here their money was taken. Once the
// Owner has resolved it (piece 34a), it's an ordinary FAILED again.
export type MyPaymentStatus = PaymentStatus | 'NEEDS_CHECK';

export interface MyPaymentView {
  id: string;
  method: PaymentMethod;
  status: MyPaymentStatus;
  amountPaise: number;
  appliedPaise: number; // what its invoice took
  creditedPaise: number; // the rest, which became lease credit
  paidOn: string | null; // YYYY-MM-DD, the day it arrived; null until it has
  receiptNumber: string | null; // null on internal and unfinished payments: no receipt
  reference: string | null; // null too when it holds a Razorpay payment id
  payer: { name: string; isMe: boolean } | null; // null when credit or the deposit paid
  failureReason: string | null; // only for the person who paid
  reversedAt: Date | null;
  createdAt: Date;
}

export interface MyPaymentListItem extends MyPaymentView, MyLeaseRef {
  invoice: { id: string; number: string; type: InvoiceType; status: InvoiceStatus };
}

// Explicit copies, like the other views, so a new column never leaks by accident.
export function toMyPaymentView(row: MyPaymentRow, tenantId: string): MyPaymentView {
  const isMe = row.paidByTenantId === tenantId;
  const arrived = row.status !== 'PENDING' && row.status !== 'FAILED';
  return {
    id: row.id,
    method: row.method,
    status: hasOpenCaptureProblem(row) ? 'NEEDS_CHECK' : row.status,
    amountPaise: row.amountPaise,
    appliedPaise: row.appliedPaise,
    creditedPaise: arrived ? row.amountPaise - row.appliedPaise : 0,
    paidOn: row.paidOn === null ? null : toDateOnly(row.paidOn),
    receiptNumber: row.receiptNumber,
    reference: tenantReference(row.reference),
    payer: row.paidBy === null ? null : { name: row.paidBy.user.name, isMe },
    // "Insufficient funds" is nobody else's business. And where Razorpay did take money, an
    // older "card declined" would be wrong, also after the Owner has resolved it.
    failureReason: isMe && row.captureProblem === null ? row.failureReason : null,
    reversedAt: row.reversedAt,
    createdAt: row.createdAt,
  };
}

function toMyPaymentListItem(row: MyPaymentListRow, tenantId: string): MyPaymentListItem {
  const { id, number, type, status, lease } = row.invoice;
  return {
    ...toMyPaymentView(row, tenantId),
    invoice: { id, number, type, status },
    ...toMyLeaseRef(lease),
  };
}

// The one filter every read goes through, receipts included: payments on an invoice of a lease
// I'm on and may see.
export function myPaymentWhere(tenantId: string): Prisma.PaymentWhereInput {
  return { invoice: { lease: myLeaseWhere(tenantId) } };
}

// GET /me/payments: newest first. The filters are ANDed with mine, so they can only narrow: a
// leaseId that isn't mine gives an empty list, like one that doesn't exist.
export async function listMyPayments(
  tenantId: string,
  query: ListMyPaymentsQuery,
): Promise<Page<MyPaymentListItem>> {
  const rows = await prisma.payment.findMany({
    where: {
      AND: [
        myPaymentWhere(tenantId),
        query.leaseId === undefined ? {} : { invoice: { leaseId: query.leaseId } },
        query.mine ? { paidByTenantId: tenantId } : {},
        pageWhere(query.cursor, 'desc'),
      ],
    },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: myPaymentListSelect,
  });
  const page = toPage(rows, query.limit);
  return {
    items: page.items.map((row) => toMyPaymentListItem(row, tenantId)),
    nextCursor: page.nextCursor,
  };
}

// GET /me/payments/:id: 404 unless it's on a lease this tenant is on and may see.
export async function getMyPayment(
  tenantId: string,
  paymentId: string,
): Promise<MyPaymentListItem> {
  const row = await prisma.payment.findFirst({
    where: { AND: [{ id: paymentId }, myPaymentWhere(tenantId)] },
    select: myPaymentListSelect,
  });
  if (!row) {
    throw notFound('Payment');
  }
  return toMyPaymentListItem(row, tenantId);
}
