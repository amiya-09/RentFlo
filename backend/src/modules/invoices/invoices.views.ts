import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  DepositStatus,
  InvoiceLineKind,
  InvoiceStatus,
  InvoiceType,
  LeaseStatus,
} from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';
import { flatSelect, toLeaseMembers, type LeaseMember } from '../leases/leases.views.js';
import { paymentSelect, toPaymentView, type PaymentView } from '../payments/payments.views.js';
import { isOverdue, isOver } from './invoices.rules.js';

// What the invoice list, the invoice page and the lease page show. A list row carries
// everything a row needs to display and link (place names with ids, who it's billed to,
// the lease), so the UI never fetches per row. `overdue` is worked out here, in the Owner's
// time zone; a browser elsewhere would get the day wrong from dueDate alone.

const memberSelect = {
  role: true,
  tenant: { select: { id: true, user: { select: { name: true } } } },
} satisfies Prisma.LeaseTenantSelect;

export const invoiceListInclude = {
  lease: {
    select: {
      id: true,
      status: true,
      flat: flatSelect,
      // "Bill to" is the PRIMARY (SPEC rule 9): the contact of record.
      tenants: { where: { role: 'PRIMARY' }, select: memberSelect },
    },
  },
} satisfies Prisma.InvoiceInclude;

export const invoiceDetailInclude = {
  lease: {
    select: {
      ...invoiceListInclude.lease.select,
      tenants: { select: memberSelect }, // everyone: any member may be the payer
      depositPaise: true,
      deposit: { select: { id: true, status: true, balancePaise: true } },
    },
  },
  lines: {
    select: { id: true, kind: true, description: true, amountPaise: true },
    orderBy: { sortOrder: 'asc' },
  },
  creditNotes: {
    where: { type: 'CREDIT_NOTE' },
    select: {
      id: true,
      number: true,
      amountPaise: true,
      reason: true,
      occurredOn: true,
      createdAt: true,
    },
    orderBy: { id: 'asc' },
  },
  payments: { select: paymentSelect, orderBy: { id: 'asc' } },
} satisfies Prisma.InvoiceInclude;

type InvoiceListRow = Prisma.InvoiceGetPayload<{ include: typeof invoiceListInclude }>;
type InvoiceDetailRow = Prisma.InvoiceGetPayload<{ include: typeof invoiceDetailInclude }>;

export interface InvoiceListItem {
  id: string;
  number: string;
  type: InvoiceType;
  status: InvoiceStatus;
  overdue: boolean;
  issueDate: string; // YYYY-MM-DD
  dueDate: string;
  periodStart: string | null; // RENT only
  periodEnd: string | null;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number; // what's still owed; 0 when VOID or CLOSED
  lease: { id: string; status: LeaseStatus };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
  billTo: { id: string; name: string } | null; // null only for a lease with no roster
}

export interface InvoiceLineView {
  id: string;
  kind: InvoiceLineKind;
  description: string;
  amountPaise: number;
}

export interface CreditNoteView {
  id: string;
  number: string | null; // always set on a credit note (CHECK CreditTransaction_links)
  amountPaise: number;
  reason: string | null;
  occurredOn: string; // YYYY-MM-DD
  createdAt: Date;
}

// What the Owner can do to the invoice, so the UI shows the right buttons.
export type InvoiceAction = 'RECORD_PAYMENT' | 'ISSUE_CREDIT_NOTE' | 'VOID';

export interface InvoiceDetail extends InvoiceListItem {
  lines: InvoiceLineView[];
  creditNotes: CreditNoteView[];
  creditedPaise: number; // Σ credit notes
  creditablePaise: number; // the most a new credit note can be for; 0 when there can't be one
  payments: PaymentView[]; // what reduced the balance, reversed ones included
  pendingPaise: number; // Razorpay orders in progress
  availablePaise: number; // what a payment can still put on this invoice; more becomes credit
  members: LeaseMember[]; // who can be the payer, primary first
  // DEPOSIT invoices only: how much of the deposit has been collected.
  deposit: {
    id: string;
    status: DepositStatus;
    balancePaise: number;
    requiredPaise: number;
  } | null;
  allowedActions: InvoiceAction[];
  daysBilled: number | null;
  daysInMonth: number | null;
  voidedAt: Date | null;
  voidReason: string | null;
  closedAt: Date | null; // a deposit invoice that stopped being collected at move-out
  createdAt: Date;
}

function dateOrNull(date: Date | null): string | null {
  return date === null ? null : toDateOnly(date);
}

// `today` is the Owner's today (ownerToday), read once per request.
export function toInvoiceListItem(row: InvoiceListRow, today: Date): InvoiceListItem {
  const { flat } = row.lease;
  const primary = row.lease.tenants.find((member) => member.role === 'PRIMARY')?.tenant;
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
    // A void or closed invoice owes nothing, although it wasn't (all) paid.
    balancePaise: isOver(row.status) ? 0 : row.totalPaise - row.paidPaise,
    lease: { id: row.lease.id, status: row.lease.status },
    flat: { id: flat.id, number: flat.number },
    floor: { id: flat.floor.id, number: flat.floor.number, label: flat.floor.label },
    building: { id: flat.floor.building.id, name: flat.floor.building.name },
    billTo: primary === undefined ? null : { id: primary.id, name: primary.user.name },
  };
}

export function toInvoiceDetail(row: InvoiceDetailRow, today: Date): InvoiceDetail {
  const creditedPaise = row.creditNotes.reduce((sum, note) => sum + note.amountPaise, 0);
  // The same rules the two endpoints check under the lock, so a button that shows is
  // refused only if something changed since the page loaded. DEPOSIT invoices have neither.
  const correctable = row.type !== 'DEPOSIT' && !isOver(row.status);
  const creditablePaise = correctable ? row.totalPaise - creditedPaise : 0;
  const pendingPaise = row.payments
    .filter((payment) => payment.status === 'PENDING')
    .reduce((sum, payment) => sum + payment.amountPaise, 0);
  const untouched = row.paidPaise === 0 && row.creditNotes.length === 0 && pendingPaise === 0;
  const { deposit, depositPaise } = row.lease;
  const allowedActions: InvoiceAction[] = [];
  // PAID too: the money becomes credit (rent handed over early).
  if (!isOver(row.status)) {
    allowedActions.push('RECORD_PAYMENT');
  }
  if (creditablePaise > 0) {
    allowedActions.push('ISSUE_CREDIT_NOTE');
  }
  if (correctable && untouched) {
    allowedActions.push('VOID');
  }
  return {
    ...toInvoiceListItem(row, today),
    lines: row.lines,
    creditNotes: row.creditNotes.map((note) => ({
      ...note,
      occurredOn: toDateOnly(note.occurredOn),
    })),
    creditedPaise,
    creditablePaise,
    payments: row.payments.map(toPaymentView),
    pendingPaise,
    availablePaise: isOver(row.status) ? 0 : row.totalPaise - row.paidPaise - pendingPaise,
    members: toLeaseMembers(row.lease.tenants),
    deposit:
      row.type === 'DEPOSIT' && deposit !== null
        ? { ...deposit, requiredPaise: depositPaise }
        : null,
    allowedActions,
    daysBilled: row.daysBilled,
    daysInMonth: row.daysInMonth,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    closedAt: row.closedAt,
    createdAt: row.createdAt,
  };
}
