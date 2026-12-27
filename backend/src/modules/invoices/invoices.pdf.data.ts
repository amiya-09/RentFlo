import type { Prisma } from '../../../generated/prisma/client.js';
import type { PaymentMethod } from '../../../generated/prisma/enums.js';
import type { BusinessDetails } from '../../lib/businessDetails.js';
import { dayLabel, todayIn } from '../../lib/dates.js';
import { joinList } from '../../lib/joinList.js';
import { formatRupees } from '../../lib/money.js';
import { oneLine, placeOf, placeSelect, purposeOf } from '../payments/payments.receipt.data.js';
import { isOver } from './invoices.rules.js';

// What an invoice's PDF says (piece 72), as plain text: no database and no drawing in here, as for
// the receipt. The Owner and the tenant get the same one.

// Not read, so it can't leak: voidReason (the Owner's own note), payment references, Razorpay ids,
// reversed and failed payments, emails and phones.
export const invoicePdfSelect = {
  number: true,
  type: true,
  status: true,
  issueDate: true,
  dueDate: true,
  periodStart: true,
  periodEnd: true,
  daysBilled: true,
  daysInMonth: true,
  totalPaise: true,
  voidedAt: true,
  closedAt: true,
  lines: { select: { description: true, amountPaise: true }, orderBy: { sortOrder: 'asc' } },
  creditNotes: {
    where: { type: 'CREDIT_NOTE' },
    select: { number: true, amountPaise: true, reason: true, occurredOn: true },
    orderBy: { id: 'asc' },
  },
  payments: {
    where: { status: 'SUCCEEDED', appliedPaise: { gt: 0 } },
    select: {
      method: true,
      appliedPaise: true,
      paidOn: true,
      receiptNumber: true,
      paidBy: { select: { user: { select: { name: true } } } },
    },
    orderBy: { id: 'asc' },
  },
  lease: {
    select: {
      flat: placeSelect,
      tenants: {
        select: { role: true, tenant: { select: { id: true, user: { select: { name: true } } } } },
      },
    },
  },
} satisfies Prisma.InvoiceSelect;

export type InvoicePdfRow = Prisma.InvoiceGetPayload<{ select: typeof invoicePdfSelect }>;

export interface InvoicePdfData {
  number: string;
  business: { name: string; address: string };
  stamp: 'VOID' | 'CLOSED' | 'CREDITED' | null; // a word across the page
  notice: string | null; // the same in a sentence, also for a part that was credited
  rows: { label: string; value: string }[];
  lines: { label: string; amount: string }[];
  total: string;
  paid: { label: string; amount: string }[]; // what has been taken off the total
  balance: string;
  creditNotes: string[];
  footer: string;
}

// A new payment method doesn't compile until it has its words here.
const PAID_BY: Record<PaymentMethod, string> = {
  RAZORPAY: 'Paid online',
  CASH: 'Paid in cash',
  UPI_DIRECT: 'Paid by UPI',
  BANK_TRANSFER: 'Paid by bank transfer',
  CREDIT: "Paid from the lease's credit",
  DEPOSIT_ADJUSTMENT: 'Paid from the deposit',
};

// "Paid by UPI by Priya Sharma on 5 December 2026 (RCPT-2026-000012)"
function paymentLabel(payment: InvoicePdfRow['payments'][number]): string {
  const { method, paidBy, paidOn, receiptNumber } = payment;
  return [
    PAID_BY[method],
    paidBy === null ? '' : ` by ${oneLine(paidBy.user.name)}`,
    paidOn === null ? '' : ` on ${dayLabel(paidOn)}`,
    receiptNumber === null ? '' : ` (${receiptNumber})`,
  ].join('');
}

function stateOf(
  invoice: InvoicePdfRow,
  timezone: string,
): Pick<InvoicePdfData, 'stamp' | 'notice'> {
  const on = (moment: Date | null) =>
    moment === null ? '' : ` on ${dayLabel(todayIn(timezone, moment))}`;
  if (invoice.status === 'VOID') {
    // Not why: that's the Owner's own note.
    return { stamp: 'VOID', notice: `VOID. Cancelled${on(invoice.voidedAt)}: nothing is owed.` };
  }
  if (invoice.status === 'CLOSED') {
    const notice = `CLOSED${on(invoice.closedAt)}. What wasn't paid by then is no longer owed.`;
    return { stamp: 'CLOSED', notice };
  }
  const creditedPaise = invoice.creditNotes.reduce((sum, note) => sum + note.amountPaise, 0);
  if (creditedPaise === 0) {
    return { stamp: null, notice: null };
  }
  const by = joinList(invoice.creditNotes.map(({ number }) => number ?? 'a credit note'));
  // Never "nothing is owed": the credit usually pays this invoice, but it may have been used on
  // another one. The balance below says what is owed.
  return creditedPaise >= invoice.totalPaise
    ? { stamp: 'CREDITED', notice: `CREDITED in full, by ${by}.` }
    : { stamp: null, notice: `${formatRupees(creditedPaise)} CREDITED, by ${by}.` };
}

// The month, and for part of one the days: "rent for December 2026" / "10 … to 31 …, 22 of 31 days".
function whatFor(invoice: InvoicePdfRow): string {
  const purpose = purposeOf(invoice);
  const capital = purpose.charAt(0).toUpperCase() + purpose.slice(1);
  const { periodStart, periodEnd, daysBilled, daysInMonth } = invoice;
  if (periodStart === null || periodEnd === null || daysBilled === daysInMonth) {
    return capital;
  }
  const days = `${dayLabel(periodStart)} to ${dayLabel(periodEnd)}`;
  return `${capital}\n${days}, ${daysBilled} of ${daysInMonth} days`;
}

// `now` is a parameter so tests can pass any instant.
export function invoicePdfData(
  invoice: InvoicePdfRow,
  settings: BusinessDetails,
  now: Date,
): InvoicePdfData {
  // Everybody is billed (SPEC rule 9), the primary tenant first.
  const names = invoice.lease.tenants
    .toSorted((a, b) => Number(b.role === 'PRIMARY') - Number(a.role === 'PRIMARY'))
    .map(({ tenant }) => oneLine(tenant.user.name));
  // From the payments listed, not paidPaise: read a moment apart, the two could disagree, and the
  // sum on the page must be right.
  const paidPaise = invoice.payments.reduce((sum, payment) => sum + payment.appliedPaise, 0);
  const balancePaise = isOver(invoice.status) ? 0 : invoice.totalPaise - paidPaise;
  return {
    number: invoice.number,
    business: {
      name: oneLine(settings.businessName),
      address: oneLine(settings.businessAddress),
    },
    ...stateOf(invoice, settings.timezone),
    rows: [
      { label: 'Issued on', value: dayLabel(invoice.issueDate) },
      { label: 'Due by', value: dayLabel(invoice.dueDate) },
      ...(names.length === 0 ? [] : [{ label: 'Billed to', value: joinList(names) }]),
      { label: 'Flat', value: placeOf(invoice.lease.flat) },
      { label: 'For', value: whatFor(invoice) },
    ],
    lines: invoice.lines.map(({ description, amountPaise }) => ({
      label: oneLine(description),
      amount: formatRupees(amountPaise),
    })),
    total: formatRupees(invoice.totalPaise),
    paid: invoice.payments.map((payment) => ({
      label: paymentLabel(payment),
      amount: formatRupees(-payment.appliedPaise),
    })),
    balance: formatRupees(balancePaise),
    creditNotes: invoice.creditNotes.map(
      ({ number, occurredOn, amountPaise, reason }) =>
        `${number ?? 'Credit note'}, ${dayLabel(occurredOn)}, ${formatRupees(amountPaise)}` +
        (reason === null ? '' : `: ${oneLine(reason)}`),
    ),
    // Payments change the balance, so the page says when it was true.
    footer: `As of ${dayLabel(todayIn(settings.timezone, now))}. This invoice was created by computer and needs no signature.`,
  };
}
