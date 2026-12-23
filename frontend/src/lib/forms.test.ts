import { describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from './api';
import { applyApiError } from './forms';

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
