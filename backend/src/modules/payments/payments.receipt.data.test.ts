import { describe, expect, it } from 'vitest';
import { fromDateOnly } from '../../lib/dates.js';
import { receiptData, type ReceiptRow, type ReceiptSettings } from './payments.receipt.data.js';
import { tenantReference } from './payments.rules.js';

// Piece 36: what a receipt says. No database and no PDF.

const SETTINGS: ReceiptSettings = {
  businessName: 'Sunrise Rentals',
  businessAddress: '12 MG Road, Bengaluru 560001',
  timezone: 'Asia/Kolkata',
};

const BUILDING = {
  name: 'Sunrise Apartments',
  addressLine1: '4 Park Street',
  addressLine2: null as string | null,
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
};

type Row = ReceiptRow & { receiptNumber: string };

// ₹15,000 by bank transfer, of which the December rent took ₹10,000.
function row(
  change: Partial<Row> = {},
  { invoice = {}, building = {} }: { invoice?: object; building?: object } = {},
): Row {
  return {
    receiptNumber: 'RCPT-2026-000045',
    method: 'BANK_TRANSFER',
    status: 'SUCCEEDED',
    amountPaise: 1_500_000,
    appliedPaise: 1_000_000,
    paidOn: fromDateOnly('2026-12-10'),
    reference: 'UTR 4021 7788 1290',
    reversedAt: null,
    paidBy: { user: { name: 'Priya Sharma' } },
    invoice: {
      number: 'INV-2026-000901',
      type: 'RENT',
      periodStart: fromDateOnly('2026-12-01'),
      lease: { flat: { number: '101', floor: { building: { ...BUILDING, ...building } } } },
      ...invoice,
    },
    ...change,
  };
}

function valueOf(payment: Row, label: string): string | undefined {
  return receiptData(payment, SETTINGS).rows.find((item) => item.label === label)?.value;
}

describe('receiptData', () => {
  it('everything on an ordinary receipt, and nothing else', () => {
    expect(receiptData(row(), SETTINGS)).toEqual({
      number: 'RCPT-2026-000045',
      business: { name: 'Sunrise Rentals', address: '12 MG Road, Bengaluru 560001' },
      stamp: null,
      rows: [
        { label: 'Received on', value: '10 December 2026' },
        { label: 'Received from', value: 'Priya Sharma' },
        {
          label: 'Flat',
          value: '101, Sunrise Apartments\n4 Park Street, Pune, Maharashtra 411001',
        },
        { label: 'Invoice', value: 'INV-2026-000901, rent for December 2026' },
        { label: 'Paid by', value: 'Bank transfer' },
        { label: 'Reference', value: 'UTR 4021 7788 1290' },
      ],
      amount: '₹15,000',
      split: [
        { label: 'Applied to INV-2026-000901', amount: '₹10,000' },
        { label: "Added to the lease's credit", amount: '₹5,000' },
      ],
    });
  });

  it.each([
    [1_500_000, [['Applied to INV-2026-000901', '₹15,000']]],
    [0, [["Added to the lease's credit", '₹15,000']]],
    [
      1_499_950,
      [
        ['Applied to INV-2026-000901', '₹14,999.50'],
        ["Added to the lease's credit", '₹0.50'],
      ],
    ],
  ])('the split when the invoice took %i paise: no line for nothing', (appliedPaise, split) => {
    const data = receiptData(row({ appliedPaise }), SETTINGS);
    expect(data.split.map(({ label, amount }) => [label, amount])).toEqual(split);
  });

  it.each([
    ['RAZORPAY', 'Online payment'],
    ['CASH', 'Cash'],
    ['UPI_DIRECT', 'UPI'],
    ['BANK_TRANSFER', 'Bank transfer'],
  ] as const)('%s is "%s"', (method, words) => {
    expect(valueOf(row({ method }), 'Paid by')).toBe(words);
  });

  it.each([
    ['RENT', '2026-11-01', 'INV-2026-000901, rent for November 2026'],
    ['DEPOSIT', null, 'INV-2026-000901, security deposit'],
    ['CHARGE', null, 'INV-2026-000901, charge'],
  ])('what it was for: %s', (type, month, words) => {
    const periodStart = month === null ? null : fromDateOnly(month);
    expect(valueOf(row({}, { invoice: { type, periodStart } }), 'Invoice')).toBe(words);
  });

  it('a second address line; a line break inside a text doesn`t push the rest down', () => {
    const building = { addressLine2: 'Near the lake' };
    expect(valueOf(row({}, { building }), 'Flat')).toBe(
      '101, Sunrise Apartments\n4 Park Street, Near the lake, Pune, Maharashtra 411001',
    );
    const paidBy = { user: { name: 'Priya\n\nSharma' } };
    expect(valueOf(row({ paidBy }), 'Received from')).toBe('Priya, Sharma');
    const typed = { ...SETTINGS, businessAddress: '12 MG Road,\r\nBengaluru\n\n560001' };
    expect(receiptData(row(), typed).business.address).toBe('12 MG Road, Bengaluru, 560001');
  });

  it('no reference, or one that holds a Razorpay id: no line', () => {
    expect(valueOf(row({ reference: null }), 'Reference')).toBeUndefined();
    expect(valueOf(row({ reference: 'pay_29QQoUBi66xm2f' }), 'Reference')).toBeUndefined();
  });

  it('REVERSED: the word, and the day as the Owner`s calendar had it', () => {
    // 00:30 on 13 December in India is still the 12th in UTC.
    const reversedAt = new Date('2026-12-12T19:00:00.000Z');
    expect(receiptData(row({ status: 'REVERSED', reversedAt }), SETTINGS).stamp).toEqual({
      word: 'REVERSED',
      sentence: 'REVERSED on 13 December 2026. This receipt is no longer valid.',
    });
  });

  it('REFUNDED: the word, with no day until piece 38 stores one', () => {
    expect(receiptData(row({ method: 'RAZORPAY', status: 'REFUNDED' }), SETTINGS).stamp).toEqual({
      word: 'REFUNDED',
      sentence: 'REFUNDED. This money was paid back.',
    });
  });

  it('a payment that can`t have a receipt is our bug, so it throws', () => {
    expect(() => receiptData(row({ method: 'CREDIT' }), SETTINGS)).toThrow('has no receipt');
    expect(() => receiptData(row({ paidBy: null }), SETTINGS)).toThrow('no payer or no date');
  });
});

describe('tenantReference', () => {
  it.each([
    'pay_29QQoUBi66xm2f',
    'Razorpay pay_29QQoUBi66xm2f, recorded by hand',
    'Razorpay:pay_29QQoUBi66xm2f.',
    'order_DaZlswtdcn9UNV',
    'Refunded in the dashboard, rfnd_FP8QHiV938haTz',
  ])('hides one of Razorpay`s ids: %s', (reference) => {
    expect(tenantReference(reference)).toBeNull();
  });

  // Anything that only looks a bit like one stays: the tenant needs their own reference.
  it.each([
    'pay_december',
    'pay_ 29QQoUBi66xm2f',
    'rent pay_2026_12',
    'pay_29QQoUBi66xm2', // 13 characters
    'pay_29QQoUBi66xm2f7', // 15
    'repay_29QQoUBi66xm2f', // not a word of its own
    'my order_book',
    'rfnd_FP8QHiV938haT', // 13
    'UTR 4021 7788 1290',
  ])('keeps %s', (reference) => {
    expect(tenantReference(reference)).toBe(reference);
  });

  it('none stays none', () => {
    expect(tenantReference(null)).toBeNull();
  });
});
