import { describe, expect, it } from 'vitest';
import { formatRupees } from './money.js';
import { INT32_MAX } from './validation.js';

// Exact strings: they appear in API error messages, so a change in them is an API change.
describe('formatRupees', () => {
  it.each([
    [0, '₹0'],
    [5, '₹0.05'], // the paise are padded: 5 paise is .05, not .5
    [50, '₹0.50'],
    [100, '₹1'],
    [99_900, '₹999'],
    [100_000, '₹1,000'],
    [150_050, '₹1,500.50'],
    [9_999_900, '₹99,999'],
    [15_000_000, '₹1,50,000'], // 1.5 lakh
    [100_000_000, '₹10,00,000'], // 10 lakh
    [1_000_000_000, '₹1,00,00,000'], // 1 crore
    [INT32_MAX, '₹2,14,74,836.47'], // the most one invoice can hold
    [-150_000, '-₹1,500'],
  ])('%i paise is %s', (paise, text) => {
    expect(formatRupees(paise)).toBe(text);
  });
});
