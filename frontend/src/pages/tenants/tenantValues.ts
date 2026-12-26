import { z } from 'zod';
import type { TenantDetail } from '@/api/tenants';
import { emailSchema, optionalTextSchema } from '@/lib/forms';
import { formatPhone, optionalMobileSchema } from '@/lib/phone';

// The backend's rules (tenants.schemas.ts) in the app's words.
const name = z.string().trim().min(1, 'Enter their name.').max(100, 'At most 100 characters.');

export const newTenantSchema = z.object({
  name,
  email: emailSchema('Enter their email address.'),
  phone: optionalMobileSchema,
  sendInvite: z.boolean(),
});

export const tenantSchema = z.object({
  name,
  phone: optionalMobileSchema,
  alternatePhone: optionalMobileSchema,
  occupation: optionalTextSchema(100),
  permanentAddress: optionalTextSchema(500),
  emergencyContactName: optionalTextSchema(100),
  emergencyContactPhone: optionalMobileSchema,
  notes: optionalTextSchema(2000),
});

export type TenantInputs = z.input<typeof tenantSchema>;
export type TenantValues = z.output<typeof tenantSchema>;

export const TENANT_FIELDS = [
  'name',
  'phone',
  'alternatePhone',
  'occupation',
  'permanentAddress',
  'emergencyContactName',
  'emergencyContactPhone',
  'notes',
] as const satisfies readonly (keyof TenantValues)[];

export function tenantInputsOf(tenant: TenantDetail): TenantInputs {
  const phone = (value: string | null) => (value === null ? '' : formatPhone(value));
  return {
    name: tenant.name,
    phone: phone(tenant.phone),
    alternatePhone: phone(tenant.alternatePhone),
    occupation: tenant.occupation ?? '',
    permanentAddress: tenant.permanentAddress ?? '',
    emergencyContactName: tenant.emergencyContactName ?? '',
    emergencyContactPhone: phone(tenant.emergencyContactPhone),
    notes: tenant.notes ?? '',
  };
}
