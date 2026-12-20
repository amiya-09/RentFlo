import type { Prisma } from '../../../generated/prisma/client.js';
import type { InvoiceType, PaymentMethod } from '../../../generated/prisma/enums.js';
import { dayLabel, monthLabel, todayIn } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { tenantReference } from './payments.rules.js';

// What a receipt says (piece 36), as plain text: no database and no PDF in here, so every rule
// about its content can be tested by comparing strings.
//
// The Owner and the tenant get the same one. The Owner will forward theirs, so anything on it
// that a tenant shouldn't see would reach them anyway.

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
  invoice: {
    select: {
      number: true,
      type: true,
      periodStart: true,
      lease: {
        select: {
          flat: {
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
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentSelect;

export type ReceiptRow = Prisma.PaymentGetPayload<{ select: typeof receiptSelect }>;

export interface ReceiptSettings {
  businessName: string;
  businessAddress: string;
  timezone: string;
}

export interface ReceiptData {
  number: string;
  business: { name: string; address: string };
  // What happened to the payment afterwards: a word across the page and a sentence under the
  // header. null while it stands.
  stamp: { word: 'REVERSED' | 'REFUNDED'; sentence: string } | null;
  rows: { label: string; value: string }[];
  amount: string;
  split: { label: string; amount: string }[]; // where the amount went; adds up to it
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

function purposeOf({ type, periodStart }: { type: InvoiceType; periodStart: Date | null }): string {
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
  if (status === 'REFUNDED') {
    // Piece 38 stores when, and adds the day here.
    return { word: 'REFUNDED', sentence: 'REFUNDED. This money was paid back.' };
  }
  return null;
}

// One paragraph, however it was typed: every line break in a name or an address would otherwise
// push the rest down, and at worst off the page.
function oneLine(text: string): string {
  return text.replace(/,?\s*\n\s*/g, ', ');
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
  const { flat } = invoice.lease;
  const { building } = flat.floor;
  const street = [building.addressLine1, building.addressLine2].filter((part) => part !== null);
  const address = `${street.join(', ')}, ${building.city}, ${building.state} ${building.pincode}`;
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
      {
        label: 'Flat',
        value: `${oneLine(`${flat.number}, ${building.name}`)}\n${oneLine(address)}`,
      },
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
  };
}
