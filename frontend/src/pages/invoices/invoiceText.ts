import {
  INVOICE_TYPE_LABEL,
  type AppliedCredit,
  type GeneratedRent,
  type InvoiceDetail,
  type InvoiceListItem,
  type IssuedCreditNote,
} from '@/api/invoices';
import { formatMonth } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import { joinList } from '@/lib/text';

// Sentences about invoices and where money went. The arithmetic for "what this will do" is
// here too: whole paise, added and subtracted, never multiplied or divided.

// "Rent, December 2026", "Deposit", "Charge".
export function invoiceFor({
  type,
  periodStart,
}: Pick<InvoiceListItem, 'type' | 'periodStart'>): string {
  const label = INVOICE_TYPE_LABEL[type];
  return periodStart === null ? label : `${label}, ${formatMonth(periodStart.slice(0, 7))}`;
}

// Money for one invoice, split as the server splits it: the invoice takes what it can
// (availablePaise: what's owed, less online payments in progress), the rest becomes credit.
export function splitOver(
  invoice: Pick<InvoiceDetail, 'availablePaise'>,
  paise: number,
): { onInvoicePaise: number; restPaise: number } {
  const onInvoicePaise = Math.min(paise, invoice.availablePaise);
  return { onInvoicePaise, restPaise: paise - onInvoicePaise };
}

// What a credit note of this much will do, before it's issued.
export function creditNoteEffect(
  invoice: Pick<InvoiceDetail, 'number' | 'availablePaise' | 'balancePaise'>,
  paise: number,
): string {
  const { onInvoicePaise, restPaise } = splitOver(invoice, paise);
  const leftPaise = invoice.balancePaise - onInvoicePaise;
  const sentences: string[] = [];
  if (onInvoicePaise > 0) {
    sentences.push(
      leftPaise === 0
        ? `Pays off what's owed on ${invoice.number}.`
        : `Takes ${formatPaise(onInvoicePaise)} off ${invoice.number}, leaving ${formatPaise(leftPaise)} owed.`,
    );
  }
  if (restPaise > 0) {
    sentences.push(
      `${formatPaise(restPaise)} becomes credit on the lease, which pays its other unpaid invoices first.`,
    );
  }
  return sentences.join(' ');
}

// Where credit went, from the server's answer.
// Nothing to say when no credit is involved.
export function creditText(credit: AppliedCredit): string[] {
  const { applied, balancePaise, sweptPaise } = credit;
  return [
    ...(applied.length === 0
      ? []
      : [
          `Credit paid ${joinList(applied.map((use) => `${formatPaise(use.amountPaise)} of ${use.number}`))}.`,
        ]),
    ...(sweptPaise === 0 ? [] : [`${formatPaise(sweptPaise)} of credit joined the deposit.`]),
    ...(balancePaise === 0 ? [] : [`The lease now has ${formatPaise(balancePaise)} of credit.`]),
  ];
}

export function generatedText({ invoice, created }: GeneratedRent): string {
  const what =
    invoice.periodStart === null ? 'that month' : formatMonth(invoice.periodStart.slice(0, 7));
  return created
    ? `Billed ${formatPaise(invoice.totalPaise)} of rent for ${what}.${paidByCredit(invoice)}`
    : `${what} had its rent invoice already, so nothing new was billed. This is it.`;
}

export function chargedText(invoice: InvoiceDetail): string {
  return `Raised a charge of ${formatPaise(invoice.totalPaise)}.${paidByCredit(invoice)}`;
}

// A new invoice is paid at once by credit waiting on the lease.
function paidByCredit({ paidPaise }: InvoiceDetail): string {
  return paidPaise === 0 ? '' : ` Credit on the lease paid ${formatPaise(paidPaise)} of it.`;
}

export function creditNotedText({ creditNote, invoice, credit }: IssuedCreditNote): string {
  return [
    `Issued credit note ${creditNote.number} of ${formatPaise(creditNote.amountPaise)} on ${invoice.number}.`,
    ...(credit === null ? [] : creditText(credit)),
  ].join(' ');
}
