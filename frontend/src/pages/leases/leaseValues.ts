import { z } from 'zod';
import type { FlatListItem } from '@/api/property';
import type { LeaseDetail, NewLease } from '@/api/leases';
import { isoDateSchema, optionalTextSchema, rupeesSchema, wholeNumberSchema } from '@/lib/forms';
import { paiseToRupeesInput } from '@/lib/money';

// The backend's rules for a draft (leases.schemas.ts) in the app's words. One schema for
// adding and editing: editing leaves the flat and the tenants as they are (their inputs
// aren't shown, and they're never sent).
export const MAX_CO_TENANTS = 9;

const leaseFields = z.object({
  flatId: z.string().min(1, 'Choose a flat.'),
  primaryTenantId: z.string().min(1, 'Choose at least one tenant.'),
  coTenantIds: z.array(z.string()).max(MAX_CO_TENANTS, 'At most 10 people on one lease.'),
  startDate: isoDateSchema('Enter the first day.'),
  endDate: isoDateSchema('Enter the last day.'),
  monthlyRentPaise: rupeesSchema(),
  depositPaise: rupeesSchema({ allowZero: true }), // ₹0 = no deposit
  noticePeriodDays: wholeNumberSchema(0, 365),
  terms: optionalTextSchema(5000),
});

// "YYYY-MM-DD" sorts as dates do, so plain text comparison is right.
export const leaseSchema = leaseFields.refine((lease) => lease.endDate >= lease.startDate, {
  path: ['endDate'],
  error: "The last day can't be before the first.",
});

// The roster alone, for "Change tenants". Picked from the plain object: Zod refuses .pick() on
// a schema with a .refine(), whose rule may need a field that was left out.
export const rosterSchema = leaseFields.pick({ primaryTenantId: true, coTenantIds: true });

export type LeaseInputs = z.input<typeof leaseSchema>;
export type LeaseValues = z.output<typeof leaseSchema>;

export const TERM_FIELDS = [
  'startDate',
  'endDate',
  'monthlyRentPaise',
  'depositPaise',
  'noticePeriodDays',
  'terms',
] as const satisfies readonly (keyof LeaseValues)[];
export type TermField = (typeof TERM_FIELDS)[number];

export const LEASE_FIELDS = [
  'flatId',
  'primaryTenantId',
  'coTenantIds',
  ...TERM_FIELDS,
] as const satisfies readonly (keyof LeaseValues)[];

// The flat's usual rent and deposit, as the inputs show them. Blank when the flat has none:
// the Owner must type the amount, and a deposit nobody entered never becomes ₹0.
export function usualAmountsOf(
  flat: Pick<FlatListItem, 'defaultRentPaise' | 'defaultDepositPaise'> | undefined,
): Pick<LeaseInputs, 'monthlyRentPaise' | 'depositPaise'> {
  const text = (paise: number | null | undefined) =>
    paise === null || paise === undefined ? '' : paiseToRupeesInput(paise);
  return {
    monthlyRentPaise: text(flat?.defaultRentPaise),
    depositPaise: text(flat?.defaultDepositPaise),
  };
}

export function newLeaseInputs(flat: FlatListItem | undefined): LeaseInputs {
  return {
    flatId: flat?.id ?? '',
    primaryTenantId: '',
    coTenantIds: [],
    startDate: '',
    endDate: '',
    ...usualAmountsOf(flat),
    noticePeriodDays: '30', // the API's own default
    terms: '',
  };
}

export function leaseInputsOf(lease: LeaseDetail): LeaseInputs {
  return {
    flatId: lease.flat.id,
    primaryTenantId: lease.tenants.find((tenant) => tenant.role === 'PRIMARY')?.id ?? '',
    coTenantIds: lease.tenants.filter((t) => t.role === 'CO_TENANT').map((tenant) => tenant.id),
    startDate: lease.startDate,
    endDate: lease.endDate,
    monthlyRentPaise: paiseToRupeesInput(lease.monthlyRentPaise),
    depositPaise: paiseToRupeesInput(lease.depositPaise),
    noticePeriodDays: String(lease.noticePeriodDays),
    terms: lease.terms ?? '',
  };
}

export function newLeaseOf({ terms, ...values }: LeaseValues): NewLease {
  return terms === null ? values : { ...values, terms };
}
