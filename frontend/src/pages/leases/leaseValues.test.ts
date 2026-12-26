import { describe, expect, it } from 'vitest';
import { aDraftLease, aFlat } from '@/test/fixtures';
import {
  leaseInputsOf,
  leaseSchema,
  newLeaseInputs,
  newLeaseOf,
  type LeaseInputs,
} from './leaseValues';

const TYPED: LeaseInputs = {
  flatId: 'a1',
  primaryTenantId: 't1',
  coTenantIds: [],
  startDate: '2027-01-01',
  endDate: '2027-11-30',
  monthlyRentPaise: '15,000.50',
  depositPaise: '0',
  noticePeriodDays: '30',
  terms: '  ',
};

function messages(changes: Partial<LeaseInputs>): Record<string, string> {
  const result = leaseSchema.safeParse({ ...TYPED, ...changes });
  return Object.fromEntries(
    (result.error?.issues ?? []).map((issue) => [issue.path.join('.'), issue.message]),
  );
}

describe('leaseSchema', () => {
  it('turns rupees into paise and leaves out blank terms', () => {
    expect(newLeaseOf(leaseSchema.parse(TYPED))).toEqual({
      flatId: 'a1',
      primaryTenantId: 't1',
      coTenantIds: [],
      startDate: '2027-01-01',
      endDate: '2027-11-30',
      monthlyRentPaise: 1_500_050,
      depositPaise: 0,
      noticePeriodDays: 30,
    });
  });

  it('a rent of ₹0 is refused; a deposit of ₹0 means none; a blank deposit is not ₹0', () => {
    expect(messages({ monthlyRentPaise: '0' })).toEqual({
      monthlyRentPaise: 'Enter an amount above ₹0.',
    });
    expect(messages({ depositPaise: '' })).toEqual({ depositPaise: 'Enter an amount.' });
  });

  it('the last day may be the first day, not earlier', () => {
    expect(messages({ endDate: '2027-01-01' })).toEqual({});
    expect(messages({ endDate: '2026-12-31' })).toEqual({
      endDate: "The last day can't be before the first.",
    });
  });

  it.each(['', '366', '-1', '30.5'])('refuses a notice period of "%s"', (noticePeriodDays) => {
    expect(messages({ noticePeriodDays })).toEqual({
      noticePeriodDays: 'Enter a whole number from 0 to 365.',
    });
  });

  it('allows 9 people beside the primary tenant, not 10', () => {
    const people = (count: number) => Array.from({ length: count }, (_, i) => `t${i + 2}`);
    expect(messages({ coTenantIds: people(9) })).toEqual({});
    expect(messages({ coTenantIds: people(10) })).toEqual({
      coTenantIds: 'At most 10 people on one lease.',
    });
  });
});

it("a new lease starts from the flat's usual amounts, blank when it has none", () => {
  const flat = {
    ...aFlat({ defaultRentPaise: 1_500_050, defaultDepositPaise: 0 }),
    currentLease: null,
  };
  expect(newLeaseInputs(flat)).toMatchObject({ monthlyRentPaise: '15000.50', depositPaise: '0' });
  const none = { ...flat, defaultRentPaise: null, defaultDepositPaise: null };
  expect(newLeaseInputs(none)).toMatchObject({ monthlyRentPaise: '', depositPaise: '' });
});

it('a draft goes into the form and comes out the same', () => {
  const draft = aDraftLease({ monthlyRentPaise: 1_500_050, terms: 'No pets' });
  const values = leaseSchema.parse(leaseInputsOf(draft));
  expect(values).toMatchObject({
    monthlyRentPaise: 1_500_050,
    depositPaise: draft.depositPaise,
    startDate: draft.startDate,
    endDate: draft.endDate,
    noticePeriodDays: 30,
    terms: 'No pets',
    primaryTenantId: draft.tenants[0]?.id,
    coTenantIds: [],
  });
});
