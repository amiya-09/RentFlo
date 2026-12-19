import type {
  InvoiceLineKind,
  InvoiceStatus,
  InvoiceType,
  PaymentStatus,
} from '../../../generated/prisma/enums.js';
import type { BillingSettings } from '../../lib/billingSettings.js';
import { addDays } from '../../lib/dates.js';
import { INT32_MAX } from '../../lib/validation.js';

// The invoice rules as pure functions (no database), so the billing tests CLAUDE.md asks for
// can call them with any input. ARCHITECTURE §2.4, §2.8, §3.2 and §4.1.

// ── Lines ──

// Extract<Union, Members> keeps only the listed members of a union: here the two line kinds
// an Owner may put on a CHARGE invoice. It's tied to Prisma's enum, so if a kind is renamed
// in the schema, this stops compiling instead of silently accepting a kind that's gone.
export type ChargeLineKind = Extract<InvoiceLineKind, 'OTHER' | 'UTILITY'>;
export const CHARGE_LINE_KINDS = ['OTHER', 'UTILITY'] as const satisfies readonly ChargeLineKind[];

// Which lines each type of invoice may have (§2.8). UTILITY on RENT is for future meter
// readings. The Record over InvoiceType means a new type must be listed here to compile.
export const LINE_KINDS_BY_TYPE = {
  RENT: ['RENT', 'PRORATION_ADJUSTMENT', 'UTILITY'],
  DEPOSIT: ['DEPOSIT'],
  CHARGE: CHARGE_LINE_KINDS,
} as const satisfies Record<InvoiceType, readonly InvoiceLineKind[]>;

export interface NewInvoiceLine {
  kind: InvoiceLineKind;
  description: string;
  amountPaise: number;
}

// Checks an invoice's lines and returns their total (the invoice's totalPaise). Callers
// build the lines themselves (the CHARGE body is validated by Zod first), so a breach here
// is a bug and throws a plain Error (a 500). The database CHECKs InvoiceLine_sign and
// Invoice_money are the backstop.
export function checkLines(type: InvoiceType, lines: readonly NewInvoiceLine[]): number {
  if (lines.length === 0) {
    throw new Error('An invoice needs at least one line');
  }
  // Annotated as a plain list of kinds: on the narrow `as const` tuple itself, `includes`
  // would only accept that tuple's own members, so checking an arbitrary kind wouldn't compile.
  const allowed: readonly InvoiceLineKind[] = LINE_KINDS_BY_TYPE[type];
  for (const line of lines) {
    if (!allowed.includes(line.kind)) {
      throw new Error(`A ${type} invoice can't have a ${line.kind} line`);
    }
    if (!Number.isInteger(line.amountPaise)) {
      throw new Error(`Line amounts are whole paise, not ${line.amountPaise}`);
    }
    // §2.8: the proration adjustment is the deduction (negative); every other line adds.
    const negative = line.kind === 'PRORATION_ADJUSTMENT';
    if (negative ? line.amountPaise >= 0 : line.amountPaise <= 0) {
      throw new Error(`A ${line.kind} line must be ${negative ? 'negative' : 'positive'}`);
    }
  }
  const total = lines.reduce((sum, line) => sum + line.amountPaise, 0);
  if (total <= 0 || total > INT32_MAX) {
    throw new Error(`An invoice total must be between 1 and ${INT32_MAX} paise, not ${total}`);
  }
  return total;
}

// ── Status ──

// Owed, so they count as unpaid (and can be overdue). PAID, VOID and CLOSED don't.
export const UNPAID_INVOICE_STATUSES = [
  'ISSUED',
  'PARTIALLY_PAID',
] as const satisfies readonly InvoiceStatus[];

// Over, whatever was paid: VOID as if never issued, CLOSED a deposit that stopped being
// collected when the lease ended (piece 26). Neither owes anything or takes a payment.
export function isOver(status: InvoiceStatus): boolean {
  return status === 'VOID' || status === 'CLOSED';
}

// The one place an invoice's status is decided (§2.4): never set by hand, always recomputed
// from what was paid. Voiding wins over everything (only allowed with nothing paid, §3.2).
// CLOSED is the exception: endLease writes it, because it isn't about what was paid.
export function computeInvoiceStatus(
  totalPaise: number,
  paidPaise: number,
  voidedAt: Date | null,
): InvoiceStatus {
  if (voidedAt !== null) {
    return 'VOID';
  }
  if (paidPaise === 0) {
    return 'ISSUED';
  }
  return paidPaise >= totalPaise ? 'PAID' : 'PARTIALLY_PAID';
}

// Overdue is derived, not stored (§2.4): still owed, and the due date is before the Owner's
// today (so it shows from D+1, SPEC rule 3).
export function isOverdue(status: InvoiceStatus, dueDate: Date, today: Date): boolean {
  const unpaid: readonly InvoiceStatus[] = UNPAID_INVOICE_STATUSES;
  return unpaid.includes(status) && dueDate < today;
}

// ── What can still be paid ──

// Razorpay orders in progress: their money is promised to the invoice (§2.7).
export function pendingTotal(
  payments: readonly { status: PaymentStatus; amountPaise: number }[],
): number {
  return payments
    .filter((payment) => payment.status === 'PENDING')
    .reduce((sum, payment) => sum + payment.amountPaise, 0);
}

// The same as one tenant sees it, for the portal's numbers and for checkout: without their own
// order, because their next checkout reuses or replaces it (§2.7). Counting it would take the
// Pay button away from somebody who only closed the window. Both use this one function, so the
// page can't offer an amount that checkout refuses.
export function pendingOfOthers(
  payments: readonly {
    status: PaymentStatus;
    amountPaise: number;
    paidByTenantId: string | null;
  }[],
  tenantId: string,
): number {
  return pendingTotal(payments.filter((payment) => payment.paidByTenantId !== tenantId));
}

// What a payment can still put on the invoice: the Owner's page and the portal show it.
export function availableToPay(
  invoice: { status: InvoiceStatus; totalPaise: number; paidPaise: number },
  pendingPaise: number,
): number {
  return isOver(invoice.status) ? 0 : invoice.totalPaise - invoice.paidPaise - pendingPaise;
}

// ── Due date ──

// When an invoice is due (SPEC rule 1, ARCHITECTURE §4.1; D9).
// offset = dueDay − generationDay (4 with the defaults 1 and 5; never negative, a CHECK).
// - DEPOSIT and CHARGE (off-cycle): issue date + offset.
// - RENT: the later of the period month's due day and issue date + offset. Issued by the job
//   on the generation day, the two are the same day. Issued later (a catch-up on the 10th,
//   an activation mid-month, last month generated today), it still gets the full offset, so
//   it's never overdue the day it arrives.
// `periodStart` is required for RENT (issueInvoice's input type guarantees it).
export function invoiceDueDate(
  type: InvoiceType,
  issueDate: Date,
  settings: Pick<BillingSettings, 'invoiceGenerationDay' | 'invoiceDueDay'>,
  periodStart?: Date,
): Date {
  const afterOffset = addDays(issueDate, settings.invoiceDueDay - settings.invoiceGenerationDay);
  if (type !== 'RENT') {
    return afterOffset;
  }
  if (periodStart === undefined) {
    throw new Error('A RENT invoice needs its period to work out the due date');
  }
  // Due days are 1–28, so every month has that day. Date.UTC: a calendar date, never local.
  const monthDue = new Date(
    Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth(), settings.invoiceDueDay),
  );
  return monthDue > afterOffset ? monthDue : afterOffset;
}
