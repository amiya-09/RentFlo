import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router-dom';
import type { z } from 'zod';
import { useCreateTenant, type Invite } from '@/api/tenants';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { newTenantSchema } from './tenantValues';

type Inputs = z.input<typeof newTenantSchema>;
type Values = z.output<typeof newTenantSchema>;

// The tenant is added even when the email fails, so this never suggests adding them again.
function addedNotice(name: string, email: string, invite: Invite | null): string {
  if (invite === null) {
    return `Added ${name}. No invite was sent: send one from this page when you're ready.`;
  }
  return invite.emailSent
    ? `Added ${name}, and emailed an invite to ${email}.`
    : `Added ${name}, but the invite email couldn't be sent. Send a new invite from this page.`;
}

// POST /tenants, then the new tenant's page.
export default function NewTenantPage() {
  const navigate = useNavigate();
  const create = useCreateTenant();
  // The email the server said is taken, for the link that finds whoever has it.
  const [takenEmail, setTakenEmail] = useState<string | null>(null);

  const form = useForm<Inputs, unknown, Values>({
    resolver: zodResolver(newTenantSchema),
    defaultValues: { name: '', email: '', phone: '', sendInvite: true },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(
    form.setError,
    ['name', 'email', 'phone', 'sendInvite'],
    (err) => {
      if (err instanceof ApiError && err.code === 'EMAIL_TAKEN') {
        form.setError('email', { type: 'server', message: err.message });
        setTakenEmail(form.getValues('email').trim());
        return true;
      }
      return false;
    },
  );

  const onSubmit = form.handleSubmit(({ phone, ...values }) => {
    setTakenEmail(null);
    return submit(async () => {
      const { tenant, invite } = await create.mutateAsync(
        phone === null ? values : { ...values, phone },
      );
      const state: NoticeState = { notice: addedNotice(tenant.name, tenant.email, invite) };
      navigate(`/tenants/${tenant.id}`, { state });
    });
  });

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Add a tenant</h1>
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
        <FieldGroup>
          <FormErrorBanner message={banner} />
          <Field data-invalid={errors.name !== undefined}>
            <FieldLabel htmlFor="name">Name</FieldLabel>
            <Input
              id="name"
              autoComplete="off"
              aria-invalid={errors.name !== undefined}
              {...form.register('name')}
            />
            <FieldError errors={[errors.name]} />
          </Field>
          <Field data-invalid={errors.email !== undefined}>
            <FieldLabel htmlFor="email">Email</FieldLabel>
            <Input
              id="email"
              type="email"
              autoComplete="off"
              aria-invalid={errors.email !== undefined}
              {...form.register('email')}
            />
            <FieldDescription>
              They log in with it. It can't be changed later, so check it.
            </FieldDescription>
            <FieldError errors={[errors.email]} />
            {takenEmail !== null && (
              <Link
                to={`/tenants?${new URLSearchParams({ search: takenEmail, archived: 'true' }).toString()}`}
                className="text-sm underline"
              >
                Find this tenant, archived ones too
              </Link>
            )}
          </Field>
          <Field data-invalid={errors.phone !== undefined}>
            <FieldLabel htmlFor="phone">Mobile number (optional)</FieldLabel>
            <Input
              id="phone"
              type="tel"
              autoComplete="off"
              aria-invalid={errors.phone !== undefined}
              {...form.register('phone')}
            />
            <FieldError errors={[errors.phone]} />
          </Field>
          <Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" {...form.register('sendInvite')} />
              Email them an invite to set their password
            </label>
            <FieldDescription>
              The invite works for 7 days. You can also send it later.
            </FieldDescription>
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <SubmitButton pending={isSubmitting} pendingText="Adding…" waitSeconds={waitSeconds}>
              Add tenant
            </SubmitButton>
            <ButtonLink to="/tenants" variant="outline">
              Cancel
            </ButtonLink>
          </div>
        </FieldGroup>
      </form>
    </section>
  );
}
