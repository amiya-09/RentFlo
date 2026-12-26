import { describe, expect, it } from 'vitest';
import { formatPhone, optionalMobileSchema } from './phone';

describe('optionalMobileSchema', () => {
  it.each(['9876543210', '98765 43210', '+91 98765-43210', '919876543210', '09876543210'])(
    '%s → +919876543210',
    (typed) => expect(optionalMobileSchema.parse(typed)).toBe('+919876543210'),
  );

  it('blank is null', () => {
    expect(optionalMobileSchema.parse('  ')).toBeNull();
  });

  it.each(['12345', '5876543210', '98765432101', '+1 987 654 3210', 'call me'])(
    'refuses %s',
    (typed) => {
      const result = optionalMobileSchema.safeParse(typed);
      expect(result.error?.issues[0]?.message).toBe('Enter a 10-digit Indian mobile number.');
    },
  );
});

it('formatPhone spaces a stored number, and leaves anything else alone', () => {
  expect(formatPhone('+919876543210')).toBe('+91 98765 43210');
  expect(formatPhone('+14155550100')).toBe('+14155550100');
});
