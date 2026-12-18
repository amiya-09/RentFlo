import { describe, expect, it } from 'vitest';
import { fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { activatableFrom, projectCredit, splitDeposit } from './leases.renew.rules.js';

// Piece 28b's pure rules: the activation window, the deposit split and the preview's projection.

describe('activatableFrom', () => {
  it("is the 1st of the month the old lease's last day falls in", () => {
    const from = (start: string) => toDateOnly(activatableFrom(fromDateOnly(start)));
    expect(from('2026-12-01')).toBe('2026-11-01'); // last day 30 Nov
    expect(from('2026-12-02')).toBe('2026-12-01'); // last day 1 Dec
    expect(from('2026-12-31')).toBe('2026-12-01');
    expect(from('2027-01-01')).toBe('2026-12-01'); // across the year
    expect(from('2027-03-01')).toBe('2027-02-01'); // last day 28 Feb
  });
});

describe('splitDeposit', () => {
  it('covers the required amount from what is held, then bills or credits the difference', () => {
    expect(splitDeposit(6_000_000, 6_600_000)).toEqual({
      carriedOverPaise: 6_000_000,
      requiredPaise: 6_600_000,
      intoDepositPaise: 6_000_000,
      billedPaise: 600_000,
      toCreditPaise: 0,
    });
    expect(splitDeposit(6_000_000, 5_000_000)).toMatchObject({
      intoDepositPaise: 5_000_000,
      billedPaise: 0,
      toCreditPaise: 1_000_000,
    });
    // ₹20,000 held of an old ₹60,000: the top-up covers the ₹40,000 never collected too.
    expect(splitDeposit(2_000_000, 6_600_000)).toMatchObject({ billedPaise: 4_600_000 });
    expect(splitDeposit(0, 0)).toMatchObject({ intoDepositPaise: 0, billedPaise: 0 });
  });
});

describe('projectCredit', () => {
  const deposit = { id: 'dep', availablePaise: 1_000_000, isDeposit: true };
  const charge = { id: 'chg', availablePaise: 500_000, isDeposit: false };

  it('pays the oldest unpaid first, a deposit invoice included, then waits', () => {
    expect(
      projectCredit({
        heldPaise: 5_000_000,
        creditPaise: 0,
        unpaid: [deposit, charge],
        creditNotes: [{ invoiceId: 'paid-rent', amountPaise: 3_100_000 }],
        newInvoicesPaise: [],
      }),
    ).toEqual({ heldPaise: 6_000_000, creditPaise: 1_600_000 });
  });

  it("pays a credit note's own invoice before older ones", () => {
    const rent = { id: 'rent', availablePaise: 3_100_000, isDeposit: false };
    expect(
      projectCredit({
        heldPaise: 5_000_000,
        creditPaise: 0,
        unpaid: [deposit, rent],
        creditNotes: [{ invoiceId: 'rent', amountPaise: 3_100_000 }],
        newInvoicesPaise: [],
      }),
    ).toEqual({ heldPaise: 5_000_000, creditPaise: 0 });
  });

  it('pays the invoices the move-out issues last', () => {
    expect(
      projectCredit({
        heldPaise: 0,
        creditPaise: 200_000,
        unpaid: [],
        creditNotes: [],
        newInvoicesPaise: [150_000],
      }),
    ).toEqual({ heldPaise: 0, creditPaise: 50_000 });
  });
});
