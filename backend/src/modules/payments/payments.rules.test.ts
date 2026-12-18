import { describe, expect, it } from 'vitest';
import { PaymentMethod } from '../../../generated/prisma/enums.js';
import { creditReversalFor, depositStatusFor, isReversibleMethod } from './payments.rules.js';

describe('depositStatusFor', () => {
  it.each([
    [0, 6_000_000, 'PENDING'],
    [2_000_000, 6_000_000, 'PENDING'], // ₹20,000 of ₹60,000
    [5_999_999, 6_000_000, 'PENDING'], // one paisa short
    [6_000_000, 6_000_000, 'HELD'],
  ])('%i of %i is %s', (balancePaise, requiredPaise, expected) => {
    expect(depositStatusFor(balancePaise, requiredPaise)).toBe(expected);
  });
});

describe('isReversibleMethod', () => {
  it('is what the Owner enters by hand, lease credit and deductions from a deposit', () => {
    expect(Object.values(PaymentMethod).filter(isReversibleMethod).sort()).toEqual([
      'BANK_TRANSFER',
      'CASH',
      'CREDIT',
      'DEPOSIT_ADJUSTMENT',
      'UPI_DIRECT',
    ]);
  });
});

describe('creditReversalFor', () => {
  it.each([
    ['CASH', 1_000, 1_000, null], // no excess, so it never touched credit
    ['CASH', 1_500, 1_000, { type: 'REVERSAL', amountPaise: -500 }],
    ['UPI_DIRECT', 700, 0, { type: 'REVERSAL', amountPaise: -700 }],
    ['CREDIT', 300, 300, { type: 'APPLIED_REVERSAL', amountPaise: 300 }],
  ] as const)('%s of %i, %i applied', (method, amountPaise, appliedPaise, expected) => {
    expect(creditReversalFor({ method, amountPaise, appliedPaise })).toEqual(expected);
  });
});
