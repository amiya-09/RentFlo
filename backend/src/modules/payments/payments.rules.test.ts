import { describe, expect, it } from 'vitest';
import { depositStatusFor } from './payments.rules.js';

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
