import { describe, expect, it } from 'vitest';
import { MY_LEASE_ID, myInvoice, myInvoiceDetail, myLease, myPayment } from '@/test/portalFixtures';
import {
  MY_PAYMENT_BADGE,
  daysText,
  floorText,
  invoiceNote,
  leaseDatesText,
  payerName,
  paymentNote,
} from './portalText';

const rohan = { name: 'Rohan Mehta', isMe: false };

describe('payments, in words', () => {
  it.each([
    [{}, null],
    [{ creditedPaise: 50_000 }, '₹500 was more than was still due and is kept as credit.'],
    [{ status: 'PENDING', payer: rohan }, 'Rohan Mehta is paying ₹15,000 now.'],
    [{ status: 'FAILED', failureReason: 'Card declined' }, 'Card declined'],
    [{ status: 'FAILED', payer: rohan }, null], // the reason isn't a roommate's business
    [
      { status: 'NEEDS_CHECK' },
      "Being checked by the Owner. Please don't pay again; they will contact you.",
    ],
    [
      { status: 'NEEDS_CHECK', payer: rohan },
      "Rohan Mehta's payment is being checked by the Owner.",
    ],
    [
      { status: 'REVERSED', reversedAt: '2026-12-03T12:00:00.000Z' },
      'Undone by the Owner on 3 Dec 2026.',
    ],
  ] as const)('%j → %s', (overrides, text) => {
    expect(paymentNote(myPayment(overrides))).toBe(text);
  });

  it("mine and unfinished: when it started, and that we don't know", () => {
    expect(paymentNote(myPayment({ status: 'PENDING' }))).toMatch(
      /^Started on \d+ Dec 2026, \d+:\d\d [ap]m\. We haven't heard yet whether it was finished\.$/,
    );
  });

  it('never the word "failed"', () => {
    const words = Object.values(MY_PAYMENT_BADGE).map(({ label }) => label);
    expect(words.join(' ')).not.toMatch(/fail/i);
  });

  it('who paid', () => {
    expect(payerName(myPayment())).toBe('You');
    expect(payerName(myPayment({ payer: rohan }))).toBe('Rohan Mehta');
    expect(payerName(myPayment({ payer: null, method: 'CREDIT' }))).toBe('From your credit');
    expect(payerName(myPayment({ payer: null, method: 'DEPOSIT_ADJUSTMENT' }))).toBe(
      'From the deposit',
    );
  });
});

describe('invoices and leases, in words', () => {
  it('why an invoice needs nothing, or is being paid', () => {
    expect(invoiceNote(myInvoice())).toBeNull();
    expect(invoiceNote(myInvoice({ status: 'VOID' }))).toMatch(/nothing to pay/);
    expect(invoiceNote(myInvoice({ status: 'CLOSED' }))).toMatch(/no longer owed/);
    expect(invoiceNote(myInvoice({ pendingPaise: 800_000 }))).toBe(
      '₹8,000 is being paid online now.',
    );
  });

  it('part of a month', () => {
    expect(daysText(myInvoiceDetail())).toBeNull();
    expect(daysText(myInvoiceDetail({ daysBilled: 17 }))).toBe('Billed for 17 of 31 days.');
    expect(daysText(myInvoiceDetail({ daysBilled: null, daysInMonth: null }))).toBeNull();
  });

  it('a lease’s dates and a floor', () => {
    expect(leaseDatesText(myLease({ id: MY_LEASE_ID }))).toBe('From 15 Mar 2026 to 14 Feb 2027');
    expect(leaseDatesText(myLease({ status: 'NOTICE', moveOutDate: '2027-01-31' }))).toBe(
      'From 15 Mar 2026. You move out on 31 Jan 2027',
    );
    expect(leaseDatesText(myLease({ status: 'ENDED', moveOutDate: '2027-01-20' }))).toBe(
      'From 15 Mar 2026 to 20 Jan 2027',
    );
    expect(leaseDatesText(myLease({ status: 'ENDED', moveOutDate: '2026-03-14' }))).toBe(
      'Called off before it began on 15 Mar 2026',
    );
    expect(floorText({ number: 0, label: null })).toBe('Ground floor');
    expect(floorText({ number: 2, label: 'Terrace' })).toBe('Terrace');
  });
});
