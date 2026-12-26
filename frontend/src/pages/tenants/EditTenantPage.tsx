import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTenant, useUpdateTenant, type TenantDetail } from '@/api/tenants';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/api';
import { pickChanged } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import {
  TENANT_FIELDS,
  tenantInputsOf,
  tenantSchema,
  type TenantInputs,
  type TenantValues,
} from './tenantValues';

// PATCH /tenants/:id with only the changed fields, then back to the tenant's page.
export default function EditTenantPage() {
  const { id = '' } = useParams();
  const page = useTenant(id);

  if (page.error instanceof ApiError && page.error.status === 404) {
    return <RecordNotFound what="tenant" listPath="/tenants" listName="Tenants" />;
  }
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Edit tenant</h1>
      {page.data !== undefined ? (
        page.data.tenant.archivedAt !== null ? (
          <Alert>
            <AlertDescription>
              <p>This tenant is archived, so they can't be changed. Unarchive them first.</p>
              <Link to={`/tenants/${id}`} className="underline">
                Back to {page.data.tenant.name}
              </Link>
            </AlertDescription>
          </Alert>
        ) : (
          <EditForm tenant={page.data.tenant} />
        )
      ) : page.isError ? (
        <LoadError
          what="this tenant"
          error={page.error}
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading the tenant…</p>
      )}
    </section>
  );
}

const INPUTS: {
  field: keyof TenantInputs;
  label: string;
  type?: 'tel';
  rows?: number; // a taller box, for longer text
  hint?: string;
}[] = [
  { field: 'name', label: 'Name' },
  { field: 'phone', label: 'Mobile number (optional)', type: 'tel' },
  { field: 'alternatePhone', label: 'Another mobile number (optional)', type: 'tel' },
  { field: 'occupation', label: 'Occupation (optional)' },
  { field: 'permanentAddress', label: 'Permanent address (optional)', rows: 3 },
  { field: 'emergencyContactName', label: 'Emergency contact (optional)' },
  { field: 'emergencyContactPhone', label: "Emergency contact's mobile (optional)", type: 'tel' },
  { field: 'notes', label: 'Notes (optional)', rows: 3, hint: 'Only you see these.' },
];

function EditForm({ tenant }: { tenant: TenantDetail }) {
  const navigate = useNavigate();
  const update = useUpdateTenant(tenant.id);
  const to = `/tenants/${tenant.id}`;
  const form = useForm<TenantInputs, unknown, TenantValues>({
    resolver: zodResolver(tenantSchema),
    defaultValues: tenantInputsOf(tenant),
  });
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, TENANT_FIELDS);

  const onSubmit = form.handleSubmit((values) =>
    submit(async () => {
      const changed = TENANT_FIELDS.filter((field) => dirtyFields[field] === true);
      const saved = await update.mutateAsync(pickChanged(values, changed));
      const state: NoticeState = { notice: `Saved ${saved.tenant.name}.` };
      navigate(to, { state });
    }),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
      <FieldGroup>
        <FormErrorBanner message={banner} />
        <p className="text-sm text-muted-foreground">
          They log in with {tenant.email}, which can't be changed.
        </p>
        {INPUTS.map(({ field, label, type, rows, hint }) => {
          const props = {
            id: field,
            autoComplete: 'off',
            'aria-invalid': errors[field] !== undefined,
            ...form.register(field),
          };
          return (
            <Field key={field} data-invalid={errors[field] !== undefined}>
              <FieldLabel htmlFor={field}>{label}</FieldLabel>
              {rows === undefined ? (
                <Input type={type ?? 'text'} {...props} />
              ) : (
                <Textarea rows={rows} {...props} />
              )}
              {hint !== undefined && <FieldDescription>{hint}</FieldDescription>}
              <FieldError errors={[errors[field]]} />
            </Field>
          );
        })}
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Saving…"
            waitSeconds={waitSeconds}
            disabled={!isDirty}
          >
            Save changes
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
