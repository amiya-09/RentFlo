import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound, validationFailed } from '../../lib/AppError.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import {
  firstDayOfMonth,
  lastDayOfMonth,
  monthLabel,
  toDateOnly,
  todayIn,
} from '../../lib/dates.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import type { Warning } from '../../lib/warnings.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { issueInvoice } from './invoices.issue.js';
import { findChargeReplay, invoiceRequestIdError } from './invoices.requestId.js';
import { ensureRentInvoice, type NotBillableReason, type RentLease } from './invoices.rent.js';
import { UNPAID_INVOICE_STATUSES } from './invoices.rules.js';
import type { CreateChargeBody, GenerateRentBody, ListInvoicesQuery } from './invoices.schemas.js';
import {
  invoiceDetailInclude,
  invoiceListInclude,
  toInvoiceDetail,
  toInvoiceListItem,
  type InvoiceDetail,
  type InvoiceListItem,
} from './invoices.views.js';

// Invoices (ARCHITECTURE §5 "Invoices"): the Owner's CHARGE invoice and the invoice reads
// (piece 20), and RENT for a month (piece 21). Owner-only (router guard).

// ── The start of every Owner money action ──

// Money can go on a lease that has started: ACTIVE, NOTICE, or ENDED (damages found at
// move-out, a charge or a month's rent missed while it ran; SPEC rule 10). Not a DRAFT,
// which isn't billed until it's activated, and not a CANCELLED one, which never started.
const MONEY_STATUSES = ['ACTIVE', 'NOTICE', 'ENDED'] as const satisfies readonly LeaseStatus[];

// The Lease FOR UPDATE first (ARCHITECTURE §1, money rows): tenant archive holds this lease
// FOR SHARE while its guard reads, so the two queue (the rule-4 race tests). Then the
// status and the archived-member rule, each refusal pointed at the `leaseId` field.
// `action` finishes the status message: "A charge can be raised on", "Rent can be
// generated for".
async function lockLeaseForMoney(
  tx: Prisma.TransactionClient,
  leaseId: string,
  action: string,
): Promise<void> {
  const lease = await lockLeaseForUpdate(tx, leaseId);
  if (!lease) {
    throw atField(notFound('Lease'), ['leaseId']);
  }
  const allowed: readonly LeaseStatus[] = MONEY_STATUSES;
  if (!allowed.includes(lease.status)) {
    throw atField(
      new AppError(
        409,
        `This lease is ${lease.status}. ${action} an ACTIVE, NOTICE or ENDED lease.`,
        'INVALID_STATUS',
      ),
      ['leaseId'],
    );
  }
  await assertNoArchivedMember(tx, leaseId, { path: ['leaseId'] });
}

// ── CHARGE ──

export interface ChargeResult {
  invoice: InvoiceDetail;
  created: boolean; // false: this requestId raised it before, and that invoice is returned
}

export async function createChargeInvoice(
  body: CreateChargeBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<ChargeResult> {
  const raise = async (tx: Prisma.TransactionClient) => {
    // Under the Lease lock, and before every other check: a retry must get its invoice back even
    // if a new charge would be refused by now. (Taking the same lock twice costs nothing.)
    await lockLeaseForUpdate(tx, body.leaseId);
    const replayId = await findChargeReplay(tx, body);
    if (replayId !== null) {
      return { invoiceId: replayId, created: false };
    }
    await lockLeaseForMoney(tx, body.leaseId, 'A charge can be raised on');

    // After the locks (§1 "Today"). A refusal above rolls the transaction back, and a
    // rollback would hand back a number anyway (counter.ts). The checks still come before
    // issueInvoice so the Counter row, which every issue in the system shares, isn't held
    // while they run (piece 20's mutation test: a number taken before the checks wasted no
    // number on a refusal, only an extra one on each success).
    const settings = await readBillingSettings(tx);
    const issueDate = todayIn(settings.timezone, new Date());
    const invoice = await issueInvoice(tx, {
      type: 'CHARGE',
      requestId: body.requestId,
      leaseId: body.leaseId,
      lines: body.lines,
      issueDate,
      settings,
      actor: { actorType: claims.role, actorUserId: claims.userId, ip },
    });
    return { invoiceId: invoice.id, created: true };
  };
  const { invoiceId, created } = await prisma.$transaction(raise).catch((err: unknown) => {
    throw invoiceRequestIdError(err);
  });
  return { invoice: await getInvoice(invoiceId), created };
}

// ── RENT for one month ──

export interface GenerateRentResult {
  invoice: InvoiceDetail;
  created: boolean; // false: the month already had its invoice, which is returned instead
  warnings: Warning[];
}

// Why a month can't be billed, as a message for the month field.
function notBillableMessage(reason: NotBillableReason, lease: RentLease, month: Date): string {
  switch (reason) {
    case 'BEFORE_START':
      return `This lease starts on ${toDateOnly(lease.startDate)}, after ${monthLabel(month)}.`;
    case 'AFTER_MOVE_OUT':
      // rentForMonth only gives this reason when there is a move-out date.
      if (lease.moveOutDate === null) {
        throw new Error('AFTER_MOVE_OUT without a move-out date');
      }
      return `This lease's move-out date is ${toDateOnly(lease.moveOutDate)}, before ${monthLabel(month)}.`;
    case 'NOTHING_DUE':
      return "The rent for these days rounds to ₹0, so there's nothing to bill.";
  }
}

// POST /invoices/generate. Idempotent: the month's RENT invoice is created once; asking
// again returns it (201 the first time, 200 after). Any month from the lease's first to
// the current one (catch-up is allowed; D9 still gives it the full due offset), and on an
// ENDED lease up to its move-out month. Future months are refused: the monthly job bills a
// month once it starts, and a bill for next month would be due before the month it's for.
export async function generateRentInvoice(
  body: GenerateRentBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<GenerateRentResult> {
  const result = await prisma.$transaction(async (tx) => {
    await lockLeaseForMoney(tx, body.leaseId, 'Rent can be generated for');
    const settings = await readBillingSettings(tx);
    const today = todayIn(settings.timezone, new Date()); // after the lock (§1 "Today")
    if (body.month > firstDayOfMonth(today)) {
      throw validationFailed([
        {
          path: ['month'],
          message: `Rent for ${monthLabel(body.month)} can't be generated before that month starts. The monthly job bills it then.`,
        },
      ]);
    }
    const lease = await tx.lease.findUniqueOrThrow({
      where: { id: body.leaseId },
      select: { id: true, startDate: true, moveOutDate: true, monthlyRentPaise: true },
    });
    const ensured = await ensureRentInvoice(tx, lease, body.month, {
      issueDate: today,
      settings,
      actor: { actorType: claims.role, actorUserId: claims.userId, ip },
    });
    switch (ensured.outcome) {
      case 'CREATED':
        return { invoiceId: ensured.invoiceId, created: true };
      case 'EXISTS':
        return { invoiceId: ensured.invoiceId, created: false };
      case 'NOT_BILLABLE':
        throw validationFailed([
          { path: ['month'], message: notBillableMessage(ensured.reason, lease, body.month) },
        ]);
      default: {
        // `never`: every outcome is handled above, so this only compiles while that's true.
        const unreachable: never = ensured;
        throw new Error(`Unhandled outcome ${JSON.stringify(unreachable)}`);
      }
    }
  });

  const invoice = await getInvoice(result.invoiceId);
  const warnings: Warning[] = [];
  // D10: a voided RENT invoice waived the month, and the unique index keeps it that way.
  if (!result.created && invoice.status === 'VOID') {
    warnings.push({
      code: 'RENT_MONTH_WAIVED',
      message: `${invoice.number} for ${monthLabel(body.month)} was voided, which waives the month. Rent can't be billed for it again; raise a charge if it's owed after all.`,
    });
  }
  return { invoice, created: result.created, warnings };
}

// ── Reads ──

// Still owed and due before the Owner's today (the same rule as isOverdue, as a filter).
function overdueWhere(today: Date): Prisma.InvoiceWhereInput {
  return { status: { in: [...UNPAID_INVOICE_STATUSES] }, dueDate: { lt: today } };
}

// GET /invoices' filters as one `where`, which the dashboard's count uses too (piece 50), so the
// two can't disagree. `today` is the Owner's.
export function invoiceWhere(
  query: Omit<ListInvoicesQuery, 'limit' | 'cursor'>,
  today: Date,
): Prisma.InvoiceWhereInput {
  const overdue =
    query.overdue === undefined
      ? {}
      : query.overdue
        ? overdueWhere(today)
        : { NOT: overdueWhere(today) };
  return {
    AND: [
      query.status === undefined ? {} : { status: query.status },
      query.type === undefined ? {} : { type: query.type },
      overdue,
      query.leaseId === undefined ? {} : { leaseId: query.leaseId },
      // Any roster member: invoices belong to the lease, and every member owes all of it.
      query.tenantId === undefined
        ? {}
        : { lease: { tenants: { some: { tenantId: query.tenantId } } } },
      query.buildingId === undefined
        ? {}
        : { lease: { flat: { floor: { buildingId: query.buildingId } } } },
      // The billing period (periodStart is inside the month), not the issue date, so only
      // RENT invoices match. Served by the periodStart index.
      query.month === undefined
        ? {}
        : { periodStart: { gte: query.month, lte: lastDayOfMonth(query.month) } },
    ],
  };
}

// Newest first (ARCHITECTURE §1 Pagination, a per-list choice): the Owner opens the list to
// see this month's bills, which oldest-first would put on the last page.
export async function listInvoices(query: ListInvoicesQuery): Promise<Page<InvoiceListItem>> {
  const today = await ownerToday(prisma);
  const rows = await prisma.invoice.findMany({
    where: { AND: [invoiceWhere(query, today), pageWhere(query.cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    include: invoiceListInclude,
  });
  const page = toPage(rows, query.limit);
  return {
    items: page.items.map((row) => toInvoiceListItem(row, today)),
    nextCursor: page.nextCursor,
  };
}

export async function getInvoice(id: string): Promise<InvoiceDetail> {
  const row = await prisma.invoice.findUnique({ where: { id }, include: invoiceDetailInclude });
  if (!row) {
    throw notFound('Invoice');
  }
  return toInvoiceDetail(row, await ownerToday(prisma));
}

// ── On the lease page ──

// The lease page shows the latest few; "see all" is GET /invoices?leaseId=. A holdover
// lease is billed every month without end, so the full list isn't bounded.
export const LEASE_PAGE_INVOICES = 12;

export interface InvoiceSummary {
  count: number; // every invoice on the lease, any status
  unpaidCount: number; // ISSUED or PARTIALLY_PAID
  overdueCount: number;
  outstandingPaise: number; // still owed across the unpaid ones
}

export interface LeaseInvoices {
  invoices: InvoiceListItem[];
  invoiceSummary: InvoiceSummary;
}

export async function leaseInvoices(leaseId: string): Promise<LeaseInvoices> {
  const today = await ownerToday(prisma);
  const [latest, count, unpaid] = await Promise.all([
    prisma.invoice.findMany({
      where: { leaseId },
      orderBy: { id: 'desc' },
      take: LEASE_PAGE_INVOICES,
      include: invoiceListInclude,
    }),
    prisma.invoice.count({ where: { leaseId } }),
    // Few rows (what's still owed on one lease), so the sums are done here.
    prisma.invoice.findMany({
      where: { leaseId, status: { in: [...UNPAID_INVOICE_STATUSES] } },
      select: { totalPaise: true, paidPaise: true, dueDate: true },
    }),
  ]);
  return {
    invoices: latest.map((row) => toInvoiceListItem(row, today)),
    invoiceSummary: {
      count,
      unpaidCount: unpaid.length,
      overdueCount: unpaid.filter((invoice) => invoice.dueDate < today).length,
      outstandingPaise: unpaid.reduce(
        (sum, invoice) => sum + invoice.totalPaise - invoice.paidPaise,
        0,
      ),
    },
  };
}
