import type { MyInvoice, MyInvoiceDetail } from '@/api/myInvoices';
import type { MyLease, MyPlace } from '@/api/myLeases';
import type { MyPayment, MyPaymentStatus } from '@/api/myPayments';
import type { Tone } from '@/components/statusLabels';
import { formatDate, formatLocalDate, formatLocalDateTime } from '@/lib/dates';
import { formatPaise } from '@/lib/money';

// Sentences the tenant portal shows on more than one screen. Never "failed": a payment stored as
// failed may be one we only stopped waiting for, and somebody who reads "failed" pays twice.

// "Flat 101, Sunrise Apartments"
export function placeText({
  flat,
  building,
}: Pick<MyPlace, 'flat'> & { building: { name: string } }) {
  return `Flat ${flat.number}, ${building.name}`;
}

export function floorText({ number, label }: MyPlace['floor']): string {
  return label ?? (number === 0 ? 'Ground floor' : `Floor ${number}`);
}

export function leaseDatesText(
  lease: Pick<MyLease, 'status' | 'startDate' | 'endDate' | 'moveOutDate'>,
) {
  const { status, startDate, endDate, moveOutDate } = lease;
  if (status === 'ENDED' && moveOutDate !== null && moveOutDate < startDate) {
    return `Called off before it began on ${formatDate(startDate)}`; // they never moved in
  }
  if (status === 'ENDED') {
    return `From ${formatDate(startDate)} to ${formatDate(moveOutDate ?? endDate)}`;
  }
  return moveOutDate === null
    ? `From ${formatDate(startDate)} to ${formatDate(endDate)}`
    : `From ${formatDate(startDate)}. You move out on ${formatDate(moveOutDate)}`;
}

// ── Payments ──

export const MY_PAYMENT_BADGE: Record<MyPaymentStatus, { label: string; tone: Tone }> = {
  PENDING: { label: 'Not finished', tone: 'waiting' },
  SUCCEEDED: { label: 'Received', tone: 'current' },
  FAILED: { label: 'Not completed', tone: 'finished' },
  NEEDS_CHECK: { label: 'Being checked', tone: 'waiting' },
  REFUNDED: { label: 'Paid back', tone: 'finished' },
  REVERSED: { label: 'Undone', tone: 'finished' },
};

export function payerName(payment: Pick<MyPayment, 'payer' | 'method'>): string {
  if (payment.payer === null) {
    return payment.method === 'CREDIT' ? 'From your credit' : 'From the deposit';
  }
  return payment.payer.isMe ? 'You' : payment.payer.name;
}

// What a payment's status means for the person reading it. null: the badge says enough.
export function paymentNote(payment: MyPayment): string | null {
  const { status, payer, amountPaise, creditedPaise, failureReason, reversedAt } = payment;
  const mine = payer?.isMe === true;
  const who = payer?.name ?? 'Somebody';
  switch (status) {
    case 'PENDING':
      return mine
        ? `Started on ${formatLocalDateTime(payment.createdAt)}. We haven't heard yet whether it was finished.`
        : `${who} is paying ${formatPaise(amountPaise)} now.`;
    case 'FAILED':
      return failureReason;
    case 'NEEDS_CHECK':
      return mine
        ? "Being checked by the Owner. Please don't pay again; they will contact you."
        : `${who}'s payment is being checked by the Owner.`;
    case 'REVERSED':
      return reversedAt === null
        ? 'Undone by the Owner.'
        : `Undone by the Owner on ${formatLocalDate(reversedAt)}.`;
    case 'SUCCEEDED':
      return creditedPaise === 0
        ? null
        : `${formatPaise(creditedPaise)} was more than was still due and is kept as credit.`;
    case 'REFUNDED':
      return null;
  }
}

// ── Invoices ──

// Why there's something to know before paying an invoice, or why it can't be paid. null: nothing.
export function invoiceNote(invoice: MyInvoice): string | null {
  switch (invoice.status) {
    case 'VOID':
      return 'Cancelled by the Owner. There is nothing to pay.';
    case 'CLOSED':
      return "Closed when you moved out. What wasn't paid by then is no longer owed.";
    case 'PAID':
      return null;
    case 'ISSUED':
    case 'PARTIALLY_PAID':
      return invoice.pendingPaise === 0
        ? null
        : `${formatPaise(invoice.pendingPaise)} is being paid online now.`;
  }
}

// "Billed for 11 of 31 days", when rent is for part of a month.
export function daysText({ daysBilled, daysInMonth }: MyInvoiceDetail): string | null {
  return daysBilled === null || daysInMonth === null || daysBilled === daysInMonth
    ? null
    : `Billed for ${daysBilled} of ${daysInMonth} days.`;
}
