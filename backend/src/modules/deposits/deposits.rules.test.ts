import { describe, expect, it } from 'vitest';
import type { DepositTransactionType } from '../../../generated/prisma/enums.js';
import {
  depositOutcome,
  depositTotals,
  planSettlement,
  type UnpaidInvoice,
} from './deposits.rules.js';

// Piece 27b: the settlement rules on their own. ₹10,000 rent and a ₹4,000 painting charge.

const unpaid = (id: string, duePaise: number, availablePaise = duePaise): UnpaidInvoice => ({
  id,
  duePaise,
  availablePaise,
  lease: { current: true },
});
// An invoice of the lease this one renews (piece 28c).
const older = (id: string, duePaise: number): UnpaidInvoice => ({
  ...unpaid(id, duePaise),
  lease: { current: false },
});
const RENT = unpaid('rent', 1_000_000);
const PAINTING = unpaid('painting', 400_000);

describe('planSettlement', () => {
  it('proposes paying every invoice from the deposit, oldest first, and refunding the rest', () => {
    const plan = planSettlement({
      balancePaise: 6_000_000,
      waitingCreditPaise: 0,
      unpaid: [RENT, PAINTING],
    });
    expect(plan).toEqual({
      rows: [
        { invoiceId: 'rent', fromCreditPaise: 0, proposedPaise: 1_000_000 },
        { invoiceId: 'painting', fromCreditPaise: 0, proposedPaise: 400_000 },
      ],
      unpaidPaise: 1_400_000,
      refundDuePaise: 4_600_000,
      shortfallPaise: 0,
      canSettle: false,
    });
  });

  it('a deposit too small pays the oldest first; the rest is a shortfall', () => {
    const plan = planSettlement({
      balancePaise: 1_000_000,
      waitingCreditPaise: 0,
      unpaid: [RENT, PAINTING],
    });
    expect(plan.rows.map((row) => row.proposedPaise)).toEqual([1_000_000, 0]);
    expect(plan).toMatchObject({ refundDuePaise: 0, shortfallPaise: 400_000, canSettle: false });
  });

  it('waiting credit pays first, the way settling will apply it', () => {
    const plan = planSettlement({
      balancePaise: 6_000_000,
      waitingCreditPaise: 1_200_000,
      unpaid: [RENT, PAINTING],
    });
    expect(plan.rows).toEqual([
      { invoiceId: 'rent', fromCreditPaise: 1_000_000, proposedPaise: 0 },
      { invoiceId: 'painting', fromCreditPaise: 200_000, proposedPaise: 200_000 },
    ]);
    expect(plan).toMatchObject({ refundDuePaise: 5_800_000, shortfallPaise: 0 });
  });

  it('an online order in progress: neither credit nor deposit takes its part, but it is still owed', () => {
    const reserved = unpaid('rent', 1_000_000, 300_000);
    const plan = planSettlement({
      balancePaise: 6_000_000,
      waitingCreditPaise: 100_000,
      unpaid: [reserved],
    });
    expect(plan.rows).toEqual([
      { invoiceId: 'rent', fromCreditPaise: 100_000, proposedPaise: 200_000 },
    ]);
    // If the order fails, the rent is owed in full, so the refund keeps room for it.
    expect(plan).toMatchObject({ unpaidPaise: 1_000_000, refundDuePaise: 5_100_000 });
  });

  it('can settle with nothing held and no credit, even with invoices still owed', () => {
    const plan = planSettlement({ balancePaise: 0, waitingCreditPaise: 0, unpaid: [RENT] });
    expect(plan).toMatchObject({ canSettle: true, refundDuePaise: 0, shortfallPaise: 1_000_000 });
    expect(planSettlement({ balancePaise: 0, waitingCreditPaise: 0, unpaid: [] }).canSettle).toBe(
      true,
    );
  });

  it('₹0 held with ₹5,000 credit and ₹8,000 owed: the credit is used up, so it can settle', () => {
    const plan = planSettlement({
      balancePaise: 0,
      waitingCreditPaise: 500_000,
      unpaid: [unpaid('a', 500_000), unpaid('b', 300_000)],
    });
    expect(plan).toMatchObject({ canSettle: true, refundDuePaise: 0, shortfallPaise: 300_000 });
  });

  it('credit above what is owed would be swept in, so it must be refunded first', () => {
    const plan = planSettlement({
      balancePaise: 0,
      waitingCreditPaise: 500_000,
      unpaid: [unpaid('a', 300_000)],
    });
    expect(plan).toMatchObject({ canSettle: false, refundDuePaise: 200_000 });
  });

  it('credit pays only its own lease: an older lease`s invoice is left to the deposit', () => {
    // ₹10,000 held, ₹5,000 credit; the old lease owes ₹8,000, the renewal ₹3,000.
    const plan = planSettlement({
      balancePaise: 1_000_000,
      waitingCreditPaise: 500_000,
      unpaid: [older('old', 800_000), unpaid('new', 300_000)],
    });
    expect(plan.rows).toEqual([
      { invoiceId: 'old', fromCreditPaise: 0, proposedPaise: 800_000 },
      { invoiceId: 'new', fromCreditPaise: 300_000, proposedPaise: 0 },
    ]);
    expect(plan).toMatchObject({ unpaidPaise: 1_100_000, refundDuePaise: 400_000 });
  });

  it('credit its own lease doesn`t need joins the deposit, which pays the older invoice', () => {
    // ₹0 held, ₹5,000 credit, nothing owed on the renewal; the old lease owes ₹3,000.
    const plan = planSettlement({
      balancePaise: 0,
      waitingCreditPaise: 500_000,
      unpaid: [older('old', 300_000)],
    });
    expect(plan.rows).toEqual([{ invoiceId: 'old', fromCreditPaise: 0, proposedPaise: 300_000 }]);
    expect(plan).toMatchObject({ refundDuePaise: 200_000, shortfallPaise: 0, canSettle: false });
  });

  it('money held can never settle', () => {
    expect(planSettlement({ balancePaise: 1, waitingCreditPaise: 0, unpaid: [] }).canSettle).toBe(
      false,
    );
  });
});

describe('depositTotals and depositOutcome', () => {
  const row = (type: DepositTransactionType, amountPaise: number) => ({ type, amountPaise });

  it('adds each row to its total, undone rows cancelling out, all shown positive', () => {
    const totals = depositTotals([
      row('COLLECTION', 6_000_000),
      row('CREDIT_TRANSFER', 200_000),
      row('DEDUCTION', -1_000_000),
      row('DEDUCTION', -400_000),
      row('DEDUCTION_REVERSAL', 400_000),
      row('REFUND', -4_800_000),
      row('RELEASE', -300_000),
    ]);
    expect(totals).toEqual({
      collectedPaise: 6_000_000,
      transferredPaise: 0,
      creditPaise: 200_000,
      deductedPaise: 1_000_000,
      refundedPaise: 4_800_000,
      releasedPaise: 300_000,
    });
  });

  it('names the outcome only once settled', () => {
    const totals = (deductedPaise: number, refundedPaise: number) => ({
      collectedPaise: deductedPaise + refundedPaise,
      transferredPaise: 0,
      creditPaise: 0,
      deductedPaise,
      refundedPaise,
      releasedPaise: 0,
    });
    expect(depositOutcome('IN_SETTLEMENT', totals(0, 5))).toBeNull();
    expect(depositOutcome('SETTLED', totals(0, 5))).toBe('FULLY_REFUNDED');
    expect(depositOutcome('SETTLED', totals(3, 5))).toBe('PARTIALLY_REFUNDED');
    expect(depositOutcome('SETTLED', totals(3, 0))).toBe('FORFEITED');
    expect(depositOutcome('SETTLED', totals(0, 0))).toBe('NOTHING_HELD');
    expect(depositOutcome('SETTLED', { ...totals(0, 0), transferredPaise: -5 })).toBe(
      'TRANSFERRED',
    );
  });
});
