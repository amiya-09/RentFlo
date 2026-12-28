import { describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from './api';
import {
  applyApiError,
  errorText,
  isoDateSchema,
  optionalRupeesSchema,
  optionalTextSchema,
  optionalWholeNumberSchema,
  pickChanged,
  rupeesSchema,
  withoutNulls,
  isGatewayTrouble,
  isUnsure,
} from './forms';

interface ChargeForm {
  leaseId: string;
  lines: { description: string; amountPaise: number }[];
  coTenantIds: string[];
}

const FIELDS = ['leaseId', 'lines', 'coTenantIds'] as const;

function validation(details: ApiError['details'], message = 'Validation failed') {
  return new ApiError(400, message, undefined, details);
}

describe('applyApiError', () => {
  it('puts each detail under its field, by the API path joined with dots', () => {
    const setError = vi.fn();
    const err = validation([
      { path: ['leaseId'], message: 'Lease not found' },
      { path: ['lines', 2, 'amountPaise'], message: 'Must be at least ₹1' },
      { path: ['coTenantIds', 1], message: 'This tenant is archived.' },
    ]);

    const banner = applyApiError<ChargeForm>(err, setError, FIELDS);

    expect(banner).toBeNull();
    expect(setError.mock.calls).toEqual([
      ['leaseId', { type: 'server', message: 'Lease not found' }],
      ['lines.2.amountPaise', { type: 'server', message: 'Must be at least ₹1' }],
      ['coTenantIds.1', { type: 'server', message: 'This tenant is archived.' }],
    ]);
  });

  it('a detail for a field the form does not have goes to the banner, so nothing is lost', () => {
    const setError = vi.fn();
    const err = validation([
      { path: ['leaseId'], message: 'Lease not found' },
      { path: ['dueDate'], message: 'Not allowed.' },
      { path: [], message: 'Body must be an object.' },
    ]);

    expect(applyApiError<ChargeForm>(err, setError, FIELDS)).toBe(
      'Not allowed. Body must be an object.',
    );
    expect(setError).toHaveBeenCalledTimes(1);
  });

  it('a refusal without details is the banner, as the server wrote it', () => {
    const setError = vi.fn();
    const err = new ApiError(409, 'This building is already archived.', 'ARCHIVED');

    expect(applyApiError<ChargeForm>(err, setError, FIELDS)).toBe(
      'This building is already archived.',
    );
    expect(setError).not.toHaveBeenCalled();
  });

  it('no answer: the NetworkError message', () => {
    const err = new NetworkError(new TypeError('Failed to fetch'));
    expect(applyApiError<ChargeForm>(err, vi.fn(), FIELDS)).toBe(
      "Couldn't reach the server. Check your connection and try again.",
    );
  });

  it('anything else (a bug): a general message, not the bug text', () => {
    expect(applyApiError<ChargeForm>(new Error('x is undefined'), vi.fn(), FIELDS)).toBe(
      'Something went wrong. Try again, and reload the page if it keeps happening.',
    );
  });
});

describe('errorText: one message for an action without fields', () => {
  it('is the refusal as the server wrote it', () => {
    expect(errorText(new ApiError(409, 'This building is already archived.', 'ARCHIVED'))).toBe(
      'This building is already archived.',
    );
  });

  it('joins every detail, since there is no field to put them under', () => {
    const err = validation([
      { path: ['amountPaise'], message: 'Too much.' },
      { path: ['requestId'], message: 'Already used for another refund.' },
    ]);
    expect(errorText(err)).toBe('Too much. Already used for another refund.');
  });

  it('no answer, or something that is not an API error', () => {
    expect(errorText(new NetworkError(new TypeError('Failed to fetch')))).toBe(
      "Couldn't reach the server. Check your connection and try again.",
    );
    expect(errorText(new Error('boom'))).toBe(
      'Something went wrong. Try again, and reload the page if it keeps happening.',
    );
  });
});

describe('rupeesSchema: typed rupees in, paise out', () => {
  it.each([
    ['15000', 1500000],
    ['1,50,000.5', 15000050],
    ['₹ 99.99', 9999],
  ])('%j → %d paise', (text, paise) => {
    expect(rupeesSchema().parse(text)).toBe(paise);
  });

  it.each([
    ['', 'Enter an amount.'],
    ['12.345', 'Use at most 2 digits after the decimal point.'],
    ['-5', 'Enter an amount in rupees, like 15,000 or 15,000.50.'],
    ['0', 'Enter an amount above ₹0.'],
    ['0.00', 'Enter an amount above ₹0.'],
  ])('%j is refused: %s', (text, message) => {
    const result = rupeesSchema().safeParse(text);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });

  it('zero passes where a field allows it', () => {
    expect(rupeesSchema({ allowZero: true }).parse('0')).toBe(0);
  });
});

describe('isoDateSchema', () => {
  it('takes a real day as the date input gives it', () => {
    expect(isoDateSchema().parse('2028-02-29')).toBe('2028-02-29');
  });

  it.each([
    ['', 'Enter the move-out date.'],
    ['2026-02-30', 'Enter a real date, like 23 Dec 2026.'],
    ['23/12/2026', 'Enter a real date, like 23 Dec 2026.'],
  ])('%j is refused: %s', (value, message) => {
    const result = isoDateSchema('Enter the move-out date.').safeParse(value);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });
});

describe('optional fields', () => {
  it('optionalRupeesSchema: blank is null, an amount is paise, zero only if allowed', () => {
    expect(optionalRupeesSchema().parse('  ')).toBeNull();
    expect(optionalRupeesSchema().parse('15,000.50')).toBe(1_500_050);
    expect(optionalRupeesSchema().safeParse('0').error?.issues[0]?.message).toBe(
      'Enter an amount above ₹0.',
    );
    expect(optionalRupeesSchema({ allowZero: true }).parse('0')).toBe(0);
    expect(optionalRupeesSchema().safeParse('abc').success).toBe(false);
  });

  it('optionalTextSchema: trimmed, blank is null, too long is refused', () => {
    expect(optionalTextSchema(5).parse('  hi ')).toBe('hi');
    expect(optionalTextSchema(5).parse('   ')).toBeNull();
    expect(optionalTextSchema(5).safeParse('longer').success).toBe(false);
  });

  it.each([
    ['', null],
    ['0', 0],
    ['1,200', 1200],
    ['100000', 100_000],
  ])('optionalWholeNumberSchema: %j → %j', (typed, value) => {
    expect(optionalWholeNumberSchema(0, 100_000).parse(typed)).toBe(value);
  });

  it.each(['-1', '1.5', '2e3', 'two', '100001', '99999999999'])(
    'optionalWholeNumberSchema refuses %j, naming the range',
    (typed) => {
      const result = optionalWholeNumberSchema(0, 100_000).safeParse(typed);
      expect(result.error?.issues[0]?.message).toBe('Enter a whole number from 0 to 1,00,000.');
    },
  );

  it('pickChanged keeps only the changed fields, nulls included; withoutNulls drops nulls', () => {
    const values = { number: '101', rent: null, notes: 'Corner', bedrooms: 0 };
    expect(pickChanged(values, ['rent', 'number'])).toEqual({ rent: null, number: '101' });
    expect(withoutNulls(values)).toEqual({ number: '101', notes: 'Corner', bedrooms: 0 });
  });
});

describe('isUnsure: may a write have happened although it did not say so?', () => {
  it.each([
    [new NetworkError(null), true, false],
    [new ApiError(500, 'Oops'), true, false],
    [new ApiError(502, 'A proxy page'), true, false],
    [new ApiError(502, 'No answer', 'GATEWAY_ERROR'), false, true], // ours: nothing changed
    [new ApiError(503, 'Busy', 'GATEWAY_BUSY'), false, true],
    [new ApiError(503, 'Nothing was changed', 'SERVER_BUSY'), false, false], // certain
    [new ApiError(503, "Can't tell", 'OUTCOME_UNKNOWN'), true, false],
    [new ApiError(409, 'No', 'INVALID_STATUS'), false, false],
    [null, false, false],
  ])('%s', (error, unsure, gateway) => {
    expect(isUnsure(error)).toBe(unsure);
    expect(isGatewayTrouble(error)).toBe(gateway);
  });
});
