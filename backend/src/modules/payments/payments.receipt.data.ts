import type { Prisma } from '../../../generated/prisma/client.js';
import type { InvoiceType, PaymentMethod } from '../../../generated/prisma/enums.js';
import type { BusinessDetails } from '../../lib/businessDetails.js';
import { dayLabel, monthLabel, todayIn } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { tenantReference } from './payments.rules.js';

// What a receipt says (piece 36), as plain text: no database and no PDF in here, so every rule
// about its content can be tested by comparing strings.
//
// The Owner and the tenant get the same one. The Owner will forward theirs, so anything on it
// that a tenant shouldn't see would reach them anyway.

// The flat and its building's address, for placeOf.
export const placeSelect = {
  select: {
    number: true,
    floor: {
      select: {
        building: {
          select: {
            name: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            pincode: true,
          },
        },
      },
    },
  },
} satisfies Prisma.LeaseSelect['flat'];

// Not read at all, so it can't leak: Razorpay ids, reversalReason and the other notes of the
// Owner's, failureReason, the capture problem, emails and phones.
export const receiptSelect = {
  receiptNumber: true,
  method: true,
  status: true,
  amountPaise: true,
  appliedPaise: true,
  paidOn: true,
  reference: true,
  reversedAt: true,
  paidBy: { select: { user: { select: { name: true } } } },
  // Refunds through Razorpay that went back through this payment (piece 38c), oldest first.
  // Failed ones aren't read: they never happened, as far as the payer can tell.
  razorpayRefunds: {
    where: { state: { not: 'FAILED' } },
    orderBy: { requestedAt: 'asc' },
    select: {
      state: true,
      amountPaise: true,
      processedAt: true,
      depositRefund: { select: { number: true } },
      creditRefund: { select: { number: true } },
    },
  },
  invoice: {
    select: {
      number: true,
      type: true,
      periodStart: true,
      lease: {
        select: {
          flat: placeSelect,
        },
      },
    },
  },
} satisfies Prisma.PaymentSelect;

export type ReceiptRow = Prisma.PaymentGetPayload<{ select: typeof receiptSelect }>;

export type ReceiptSettings = BusinessDetails;

export interface ReceiptData {
  number: string;
  business: { name: string; address: string };
  // A reversal: a word across the page and a sentence under the header. null while it stands.
  // A payment is never REFUNDED (Payment_not_refunded, 38a): a refund through Razorpay pays out
  // lease money, and the receipt stays valid.
  stamp: { word: 'REVERSED'; sentence: string } | null;
  rows: { label: string; value: string }[];
  amount: string;
  split: { label: string; amount: string }[]; // where the amount went; adds up to it
  // One sentence per refund through Razorpay that went back through this payment (piece 38c).
  // The receipt stays valid: the money did arrive, and the refund paid out the lease's deposit
  // or credit, not this payment.
  refunds: string[];
}

// Every method except the two that only move money between our own ledgers. A new payment method
// won't compile until it has its words here.
const METHOD_WORDS: Record<Exclude<PaymentMethod, 'CREDIT' | 'DEPOSIT_ADJUSTMENT'>, string> = {
  RAZORPAY: 'Online payment',
  CASH: 'Cash',
  UPI_DIRECT: 'UPI',
  BANK_TRANSFER: 'Bank transfer',
};

function methodWords(method: PaymentMethod): string {
  if (method === 'CREDIT' || method === 'DEPOSIT_ADJUSTMENT') {
    throw new Error(`A ${method} payment has no receipt`); // it never gets a number either
  }
  return METHOD_WORDS[method];
}

// "rent for December 2026". Also on the invoice itself (invoices.pdf.data.ts).
export function purposeOf({
  type,
  periodStart,
}: {
  type: InvoiceType;
  periodStart: Date | null;
}): string {
  switch (type) {
    case 'RENT':
      return periodStart === null ? 'rent' : `rent for ${monthLabel(periodStart)}`;
    case 'DEPOSIT':
      return 'security deposit';
    case 'CHARGE':
      return 'charge';
  }
}

function stampOf(
  { status, reversedAt }: Pick<ReceiptRow, 'status' | 'reversedAt'>,
  timezone: string,
): ReceiptData['stamp'] {
  if (status === 'REVERSED') {
    // The day, as the Owner's calendar had it. Always set on a REVERSED payment (Payment_dates).
    const day = reversedAt === null ? '' : ` on ${dayLabel(todayIn(timezone, reversedAt))}`;
    // Not why: that's the Owner's own note, and it may name another tenant.
    return { word: 'REVERSED', sentence: `REVERSED${day}. This receipt is no longer valid.` };
  }
  return null;
}

// "Razorpay sent ₹5,000 back to the same account on 22 December 2026 as a refund of the lease's
// deposit (RFD-2026-000007)." While Razorpay is still sending it: "on its way".
function refundSentence(
  refund: ReceiptRow['razorpayRefunds'][number],
  timezone: string,
): string | null {
  const ledger = refund.depositRefund !== null ? 'deposit' : 'credit';
  const number = refund.depositRefund?.number ?? refund.creditRefund?.number;
  if (number === undefined || number === null) {
    return null; // a capture problem's refund: that payment has no receipt
  }
  const amount = formatRupees(refund.amountPaise);
  const what = `a refund of the lease's ${ledger} (${number})`;
  if (refund.state === 'PROCESSED' && refund.processedAt !== null) {
    const day = dayLabel(todayIn(timezone, refund.processedAt));
    return `Razorpay sent ${amount} back to the same account on ${day} as ${what}.`;
  }
  return `${amount} is on its way back to the same account through Razorpay, as ${what}.`;
}

// One paragraph, however it was typed: every line break in a name or an address would otherwise
// push the rest down, and at worst off the page.
export function oneLine(text: string): string {
  return text.replace(/,?\s*\n\s*/g, ', ');
}

// "101, Sunrise Apartments", and the building's address on the next line.
export function placeOf(flat: ReceiptRow['invoice']['lease']['flat']): string {
  const { building } = flat.floor;
  const street = [building.addressLine1, building.addressLine2].filter((part) => part !== null);
  const address = `${street.join(', ')}, ${building.city}, ${building.state} ${building.pincode}`;
  return `${oneLine(`${flat.number}, ${building.name}`)}\n${oneLine(address)}`;
}

// `payment` must have its receipt number; without one there is no receipt (getReceipt).
export function receiptData(
  payment: ReceiptRow & { receiptNumber: string },
  settings: ReceiptSettings,
): ReceiptData {
  const { invoice, paidBy, paidOn, amountPaise, appliedPaise } = payment;
  // Money that came in always has both. A bug, not something to print as "unknown".
  if (paidBy === null || paidOn === null) {
    throw new Error(`${payment.receiptNumber} has no payer or no date`);
  }
  const reference = tenantReference(payment.reference);
  const creditedPaise = amountPaise - appliedPaise;

  return {
    number: payment.receiptNumber,
    business: {
      name: oneLine(settings.businessName),
      address: oneLine(settings.businessAddress),
    },
    stamp: stampOf(payment, settings.timezone),
    rows: [
      { label: 'Received on', value: dayLabel(paidOn) },
      { label: 'Received from', value: oneLine(paidBy.user.name) },
      { label: 'Flat', value: placeOf(invoice.lease.flat) },
      { label: 'Invoice', value: `${invoice.number}, ${purposeOf(invoice)}` },
      { label: 'Paid by', value: methodWords(payment.method) },
      ...(reference === null ? [] : [{ label: 'Reference', value: oneLine(reference) }]),
    ],
    amount: formatRupees(amountPaise),
    // Not the invoice's balance: it changes with the next payment, and a receipt must say the
    // same every time it's downloaded.
    split: [
      { label: `Applied to ${invoice.number}`, paise: appliedPaise },
      { label: "Added to the lease's credit", paise: creditedPaise },
    ]
      .filter(({ paise }) => paise > 0)
      .map(({ label, paise }) => ({ label, amount: formatRupees(paise) })),
    refunds: payment.razorpayRefunds
      .map((refund) => refundSentence(refund, settings.timezone))
      .filter((sentence) => sentence !== null),
  };
}
