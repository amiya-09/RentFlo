import { describe, expect, it } from 'vitest';
import { fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { INT32_MAX } from '../../lib/validation.js';
import {
  checkLines,
  computeInvoiceStatus,
  invoiceDueDate,
  isOverdue,
  type NewInvoiceLine,
} from './invoices.rules.js';

// Piece 20: the invoice rules as pure functions (no database). Billing logic, so CLAUDE.md
// wants these tested directly.

const DEFAULTS = { invoiceGenerationDay: 1, invoiceDueDay: 5 }; // offset 4

function due(...args: Parameters<typeof invoiceDueDate>): string {
  return toDateOnly(invoiceDueDate(...args));
}

function line(kind: NewInvoiceLine['kind'], amountPaise: number): NewInvoiceLine {
  return { kind, description: kind, amountPaise };
}

describe('computeInvoiceStatus', () => {
  it('is ISSUED with nothing paid, PARTIALLY_PAID, PAID when paid in full, VOID when voided', () => {
    expect(computeInvoiceStatus(10_000, 0, null)).toBe('ISSUED');
    expect(computeInvoiceStatus(10_000, 1, null)).toBe('PARTIALLY_PAID');
    expect(computeInvoiceStatus(10_000, 9_999, null)).toBe('PARTIALLY_PAID');
    expect(computeInvoiceStatus(10_000, 10_000, null)).toBe('PAID');
    // Voiding wins (it's only allowed with nothing paid, but the rule doesn't depend on that).
    expect(computeInvoiceStatus(10_000, 0, new Date())).toBe('VOID');
  });
});

describe('isOverdue', () => {
  const today = fromDateOnly('2026-12-10');
  it('is true only for an unpaid invoice due before today', () => {
    expect(isOverdue('ISSUED', fromDateOnly('2026-12-09'), today)).toBe(true);
    expect(isOverdue('PARTIALLY_PAID', fromDateOnly('2026-12-09'), today)).toBe(true);
    expect(isOverdue('ISSUED', today, today)).toBe(false); // due today: not yet (D+1)
    expect(isOverdue('PAID', fromDateOnly('2026-12-01'), today)).toBe(false);
    expect(isOverdue('VOID', fromDateOnly('2026-12-01'), today)).toBe(false);
  });
});

describe('invoiceDueDate', () => {
  it('dates DEPOSIT and CHARGE invoices issue date + (due day − generation day)', () => {
    const issued = fromDateOnly('2026-12-10');
    expect(due('CHARGE', issued, DEFAULTS)).toBe('2026-12-14');
    expect(due('DEPOSIT', issued, DEFAULTS)).toBe('2026-12-14');
    expect(due('CHARGE', issued, { invoiceGenerationDay: 3, invoiceDueDay: 10 })).toBe(
      '2026-12-17',
    );
    // Generation and due on the same day: due the day it's issued.
    expect(due('CHARGE', issued, { invoiceGenerationDay: 5, invoiceDueDay: 5 })).toBe('2026-12-10');
    // Across the end of a month and a year.
    expect(due('CHARGE', fromDateOnly('2026-12-30'), DEFAULTS)).toBe('2027-01-03');
  });

  it('dates RENT the later of the month`s due day and issue date + offset (D9)', () => {
    const december = fromDateOnly('2026-12-01');
    // The job on the generation day: both rules give the 5th.
    expect(due('RENT', fromDateOnly('2026-12-01'), DEFAULTS, december)).toBe('2026-12-05');
    // A catch-up on the 10th still gets four days, so it isn't overdue on arrival.
    expect(due('RENT', fromDateOnly('2026-12-10'), DEFAULTS, december)).toBe('2026-12-14');
    // An activation mid-month: the period starts on move-in.
    expect(due('RENT', fromDateOnly('2026-12-12'), DEFAULTS, fromDateOnly('2026-12-12'))).toBe(
      '2026-12-16',
    );
    // Last month, generated today.
    expect(due('RENT', fromDateOnly('2026-12-10'), DEFAULTS, fromDateOnly('2026-11-01'))).toBe(
      '2026-12-14',
    );
    // Next month, generated early: its own due day is later.
    expect(due('RENT', fromDateOnly('2026-12-20'), DEFAULTS, fromDateOnly('2027-01-01'))).toBe(
      '2027-01-05',
    );
  });

  it('refuses a RENT invoice without its period', () => {
    expect(() => invoiceDueDate('RENT', fromDateOnly('2026-12-01'), DEFAULTS)).toThrow(
      'A RENT invoice needs its period',
    );
  });
});

describe('checkLines', () => {
  it('returns the sum of the lines, a negative proration included', () => {
    expect(checkLines('CHARGE', [line('OTHER', 150_000), line('UTILITY', 90_050)])).toBe(240_050);
    expect(
      checkLines('RENT', [line('RENT', 3_100_000), line('PRORATION_ADJUSTMENT', -1_100_000)]),
    ).toBe(2_000_000);
    expect(checkLines('DEPOSIT', [line('DEPOSIT', 6_000_000)])).toBe(6_000_000);
  });

  it('refuses a line of the wrong sign', () => {
    expect(() => checkLines('CHARGE', [line('OTHER', 0)])).toThrow('must be positive');
    expect(() => checkLines('CHARGE', [line('UTILITY', -100)])).toThrow('must be positive');
    expect(() => checkLines('RENT', [line('RENT', 100), line('PRORATION_ADJUSTMENT', 50)])).toThrow(
      'must be negative',
    );
    expect(() => checkLines('CHARGE', [line('OTHER', 1.5)])).toThrow('whole paise');
  });

  it('refuses a line kind the invoice type may not have', () => {
    expect(() => checkLines('CHARGE', [line('RENT', 100)])).toThrow(
      "A CHARGE invoice can't have a RENT line",
    );
    expect(() => checkLines('DEPOSIT', [line('OTHER', 100)])).toThrow(
      "A DEPOSIT invoice can't have a OTHER line",
    );
    expect(() => checkLines('RENT', [line('DEPOSIT', 100)])).toThrow(
      "A RENT invoice can't have a DEPOSIT line",
    );
  });

  it('refuses no lines, a total of zero or less, and a total above Int32', () => {
    expect(() => checkLines('CHARGE', [])).toThrow('at least one line');
    expect(() =>
      checkLines('RENT', [line('RENT', 100), line('PRORATION_ADJUSTMENT', -100)]),
    ).toThrow('between 1 and');
    expect(() => checkLines('CHARGE', [line('OTHER', INT32_MAX), line('OTHER', 1)])).toThrow(
      'between 1 and',
    );
  });
});
