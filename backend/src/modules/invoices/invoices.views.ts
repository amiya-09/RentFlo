import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  InvoiceLineKind,
  InvoiceStatus,
  InvoiceType,
  LeaseStatus,
} from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';
import { flatSelect } from '../leases/leases.views.js';
import { isOverdue } from './invoices.rules.js';

// What the invoice list, the invoice page and the lease page show. A list row carries
// everything a row needs to display and link (place names with ids, who it's billed to,
// the lease), so the UI never fetches per row. `overdue` is worked out here, in the Owner's
// time zone; a browser elsewhere would get the day wrong from dueDate alone.

export const invoiceListInclude = {
  lease: {
    select: {
      id: true,
      status: true,
      flat: flatSelect,
      // "Bill to" is the PRIMARY (SPEC rule 9): the contact of record.
      tenants: {
        where: { role: 'PRIMARY' },
        select: { tenant: { select: { id: true, user: { select: { name: true } } } } },
      },
    },
  },
} satisfies Prisma.InvoiceInclude;

export const invoiceDetailInclude = {
  ...invoiceListInclude,
  lines: {
    select: { id: true, kind: true, description: true, amountPaise: true },
    orderBy: { sortOrder: 'asc' },
  },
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
  balancePaise: number; // what's still owed; 0 when VOID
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

// Payments (piece 25) and credit notes (piece 24) join as extra keys.
export interface InvoiceDetail extends InvoiceListItem {
  lines: InvoiceLineView[];
  daysBilled: number | null;
  daysInMonth: number | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
}

function dateOrNull(date: Date | null): string | null {
  return date === null ? null : toDateOnly(date);
}

// `today` is the Owner's today (ownerToday), read once per request.
export function toInvoiceListItem(row: InvoiceListRow, today: Date): InvoiceListItem {
  const { flat } = row.lease;
  const primary = row.lease.tenants[0]?.tenant;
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
    // A void invoice owes nothing, although nothing was paid on it.
    balancePaise: row.status === 'VOID' ? 0 : row.totalPaise - row.paidPaise,
    lease: { id: row.lease.id, status: row.lease.status },
    flat: { id: flat.id, number: flat.number },
    floor: { id: flat.floor.id, number: flat.floor.number, label: flat.floor.label },
    building: { id: flat.floor.building.id, name: flat.floor.building.name },
    billTo: primary === undefined ? null : { id: primary.id, name: primary.user.name },
  };
}

export function toInvoiceDetail(row: InvoiceDetailRow, today: Date): InvoiceDetail {
  return {
    ...toInvoiceListItem(row, today),
    lines: row.lines,
    daysBilled: row.daysBilled,
    daysInMonth: row.daysInMonth,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    createdAt: row.createdAt,
  };
}
