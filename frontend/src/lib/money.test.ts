import { describe, expect, it } from 'vitest';
import { MAX_PAISE, formatPaise, paiseToRupeesInput, parseRupeesToPaise } from './money';

describe('formatPaise', () => {
  it.each([
    [0, '₹0'],
    [100, '₹1'],
    [50, '₹0.50'],
    [5, '₹0.05'],
    [1_500_000, '₹15,000'],
    [1_500_050, '₹15,000.50'],
    [15_000_000, '₹1,50,000'],
    [1_234_567_890, '₹1,23,45,678.90'],
    [MAX_PAISE, '₹2,14,74,836.47'],
    [-50_000, '-₹500'],
    [-1_500_005, '-₹15,000.05'],
  ])('%i paise → %s', (paise, text) => {
    expect(formatPaise(paise)).toBe(text);
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s: not whole paise', (value) => {
    expect(() => formatPaise(value)).toThrow('Not an amount in paise');
  });
});

describe('parseRupeesToPaise', () => {
  it.each([
    ['15000', 1_500_000],
    ['15,000', 1_500_000],
    ['1,50,000', 15_000_000],
    ['150,000', 15_000_000],
    ['15000.5', 1_500_050],
    ['15000.05', 1_500_005],
    ['  ₹ 15,000.50 ', 1_500_050],
    ['₹15000', 1_500_000],
    ['0', 0],
    ['0.00', 0],
    ['007', 700],
    // Each of these is wrong when computed as rupees × 100 in floating point.
    ['0.29', 29],
    ['1.13', 113],
    ['4.35', 435],
    ['1,005.99', 100_599],
    ['21474836.47', MAX_PAISE],
  ])('%j → %i paise', (input, paise) => {
    expect(parseRupeesToPaise(input)).toEqual({ ok: true, paise });
  });

  it.each([
    ['', 'Enter an amount.'],
    ['   ', 'Enter an amount.'],
    ['₹', 'Enter an amount.'],
    ['abc', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['-500', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['15 000', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['1e5', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    [',500', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['500,', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['1,,000', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['15.', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['1.000,50', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['15.505', 'Use at most 2 digits after the decimal point.'],
    ['21474836.48', 'The most is ₹2,14,74,836.47.'],
    ['21474837', 'The most is ₹2,14,74,836.47.'],
    ['123456789012345678901234567890', 'The most is ₹2,14,74,836.47.'],
  ])('%j is refused: %s', (input, message) => {
    expect(parseRupeesToPaise(input)).toEqual({ ok: false, message });
  });
});

describe('paiseToRupeesInput', () => {
  it.each([
    [1_500_000, '15000'],
    [1_500_050, '15000.50'],
    [15_000_000, '150000'],
    [5, '0.05'],
    [0, '0'],
  ])('%i paise → %s', (paise, text) => {
    expect(paiseToRupeesInput(paise)).toBe(text);
  });

  it('reads back to the same paise', () => {
    for (const paise of [0, 1, 99, 100, 1_500_050, MAX_PAISE]) {
      expect(parseRupeesToPaise(paiseToRupeesInput(paise))).toEqual({ ok: true, paise });
    }
  });
});
