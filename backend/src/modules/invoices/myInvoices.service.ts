import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  InvoiceLineKind,
  InvoiceStatus,
  InvoiceType,
} from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import {
  myLeaseRefSelect,
  myLeaseWhere,
  toMyLeaseRef,
  type MyLeaseRef,
} from '../leases/myLeases.service.js';
import {
  myPaymentSelect,
  toMyPaymentView,
  type MyPaymentView,
} from '../payments/myPayments.service.js';
import { MIN_ONLINE_PAYMENT_PAISE } from '../payments/payments.rules.js';
import {
  availableToPay,
  isOverdue,
  isOver,
  pendingOfOthers,
  pendingTotal,
  UNPAID_INVOICE_STATUSES,
} from './invoices.rules.js';
import type { ListMyInvoicesQuery } from './invoices.schemas.js';

// The tenant portal's invoices (GET /me/invoices, /me/invoices/:id; piece 33). Every member of
// the lease sees all of its invoices (SPEC rule 9). The tenant id comes from the token
// (requireActiveTenant), never from the request.

const myInvoiceSelect = {
  id: true,
  number: true,
  type: true,
  status: true,
  issueDate: true,
  dueDate: true,
  periodStart: true,
  periodEnd: true,
  totalPaise: true,
  paidPaise: true,
  lease: myLeaseRefSelect,
} satisfies Prisma.InvoiceSelect;

// A list row needs only the payments in progress, and whether they're mine (never sent).
const myInvoiceListSelect = {
  ...myInvoiceSelect,
  payments: {
    where: { status: 'PENDING' },
    select: { status: true, amountPaise: true, paidByTenantId: true },
  },
} satisfies Prisma.InvoiceSelect;

// Not read: voidReason, the Owner's own note. A credit note's reason is sent, because it
// explains a change to the tenant's bill.
const myInvoiceDetailSelect = {
  ...myInvoiceSelect,
  daysBilled: true,
  daysInMonth: true,
  lines: {
    select: { kind: true, description: true, amountPaise: true },
    orderBy: { sortOrder: 'asc' },
  },
  creditNotes: {
    where: { type: 'CREDIT_NOTE' },
    select: { number: true, amountPaise: true, reason: true, occurredOn: true },
    orderBy: { id: 'asc' },
  },
  payments: { select: myPaymentSelect, orderBy: { id: 'asc' } },
} satisfies Prisma.InvoiceSelect;

type MyInvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof myInvoiceListSelect }>;

export interface MyInvoiceListItem extends MyLeaseRef {
  id: string;
  number: string;
  type: InvoiceType;
  status: InvoiceStatus;
  overdue: boolean; // in the Owner's time zone
  issueDate: string; // YYYY-MM-DD
  dueDate: string;
  periodStart: string | null; // RENT only
  periodEnd: string | null;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number; // what's still owed; 0 when VOID or CLOSED
  pendingPaise: number; // online payments in progress, anyone's
  // The most I can pay now. My own payment in progress isn't taken off (pendingOfOthers), so
  // this plus pendingPaise can be more than the balance. Checkout checks again, locked.
  availablePaise: number;
  canPay: boolean; // enough is available for an online payment
}

export interface MyInvoiceDetail extends MyInvoiceListItem {
  lines: { kind: InvoiceLineKind; description: string; amountPaise: number }[];
  daysBilled: number | null; // RENT only
  daysInMonth: number | null;
  creditNotes: {
    number: string | null; // always set on a credit note (CHECK CreditTransaction_links)
    amountPaise: number;
    reason: string | null;
    occurredOn: string; // YYYY-MM-DD
  }[];
  payments: MyPaymentView[]; // oldest first
}

function dateOrNull(date: Date | null): string | null {
  return date === null ? null : toDateOnly(date);
}

// Explicit copies, like the other views, so a new column never leaks by accident.
function toMyInvoiceListItem(row: MyInvoiceRow, tenantId: string, today: Date): MyInvoiceListItem {
  const availablePaise = availableToPay(row, pendingOfOthers(row.payments, tenantId));
  return {
    id: row.id,
    number: row.number,
    type: row.type,
    status: row.status,
    overdue: isOverdue(row.status, row.dueDate, today),
    issueDate: toDateOnly(row.issueDate),
    dueDate: toDateOnly(row.dueDate),
    periodStart: dateOrNull(row.periodStart),
    periodEnd: dateOrNull(row.periodEnd),
    totalPaise: row.totalPaise,
    paidPaise: row.paidPaise,
    balancePaise: isOver(row.status) ? 0 : row.totalPaise - row.paidPaise,
    pendingPaise: pendingTotal(row.payments),
    availablePaise,
    canPay: availablePaise >= MIN_ONLINE_PAYMENT_PAISE,
    ...toMyLeaseRef(row.lease),
  };
}

// The one filter every read goes through, the PDF too: invoices of a lease I'm on and may see.
export function myInvoiceWhere(tenantId: string): Prisma.InvoiceWhereInput {
  return { lease: myLeaseWhere(tenantId) };
}

// GET /me/invoices: newest first. The filters are ANDed with mine, so they can only narrow: a
// leaseId that isn't mine gives an empty list, like one that doesn't exist.
export async function listMyInvoices(
  tenantId: string,
  query: ListMyInvoicesQuery,
): Promise<Page<MyInvoiceListItem>> {
  const today = await ownerToday(prisma);
  const rows = await prisma.invoice.findMany({
    where: {
      AND: [
        myInvoiceWhere(tenantId),
        query.status === undefined ? {} : { status: query.status },
        query.unpaid ? { status: { in: [...UNPAID_INVOICE_STATUSES] } } : {},
        query.leaseId === undefined ? {} : { leaseId: query.leaseId },
        pageWhere(query.cursor, 'desc'),
      ],
    },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: myInvoiceListSelect,
  });
  const page = toPage(rows, query.limit);
  return {
    items: page.items.map((row) => toMyInvoiceListItem(row, tenantId, today)),
    nextCursor: page.nextCursor,
  };
}

// GET /me/invoices/:id: 404 unless it's on a lease this tenant is on and may see.
export async function getMyInvoice(tenantId: string, invoiceId: string): Promise<MyInvoiceDetail> {
  const row = await prisma.invoice.findFirst({
    where: { AND: [{ id: invoiceId }, myInvoiceWhere(tenantId)] },
    select: myInvoiceDetailSelect,
  });
  if (!row) {
    throw notFound('Invoice');
  }
  return {
    ...toMyInvoiceListItem(row, tenantId, await ownerToday(prisma)),
    lines: row.lines.map(({ kind, description, amountPaise }) => ({
      kind,
      description,
      amountPaise,
    })),
    daysBilled: row.daysBilled,
    daysInMonth: row.daysInMonth,
    creditNotes: row.creditNotes.map(({ number, amountPaise, reason, occurredOn }) => ({
      number,
      amountPaise,
      reason,
      occurredOn: toDateOnly(occurredOn),
    })),
    payments: row.payments.map((payment) => toMyPaymentView(payment, tenantId)),
  };
}
