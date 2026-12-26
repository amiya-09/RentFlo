import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { useReplaceLeaseTenants, type LeaseDetail, type Roster } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { SubmitButton } from '@/components/SubmitButton';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { LeaseActionPage } from './LeaseActionPage';
import { leaseInputsOf, rosterSchema } from './leaseValues';
import { RosterPicker } from './RosterPicker';

// PUT /leases/:id/tenants: the whole new roster. A draft only.
export default function LeaseTenantsPage() {
  return (
    <LeaseActionPage title="Change tenants" action="REPLACE_TENANTS">
      {(lease) => <RosterForm lease={lease} />}
    </LeaseActionPage>
  );
}

function RosterForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const replace = useReplaceLeaseTenants(lease.id);
  const to = `/leases/${lease.id}`;
  const { primaryTenantId, coTenantIds } = leaseInputsOf(lease);
  const form = useForm<Roster>({
    resolver: zodResolver(rosterSchema),
    defaultValues: { primaryTenantId, coTenantIds },
  });
  const { errors, isDirty, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, [
    'primaryTenantId',
    'coTenantIds',
  ]);
  const [primary, others] = useWatch({
    control: form.control,
    name: ['primaryTenantId', 'coTenantIds'],
  });

  const onSubmit = form.handleSubmit((roster) =>
    submit(async () => {
      const { warnings } = await replace.mutateAsync(roster);
      const state: NoticeState = { notice: 'Changed the tenants.', warnings };
      navigate(to, { state });
    }),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl space-y-4">
      <FormErrorBanner message={banner} />
      <RosterPicker
        roster={{ primaryTenantId: primary, coTenantIds: others }}
        knownNames={Object.fromEntries(lease.tenants.map((tenant) => [tenant.id, tenant.name]))}
        errors={errors}
        onChange={(roster) => {
          form.setValue('primaryTenantId', roster.primaryTenantId, { shouldDirty: true });
          form.setValue('coTenantIds', roster.coTenantIds, { shouldDirty: true });
          form.clearErrors();
        }}
      />
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton
          pending={isSubmitting}
          pendingText="Saving…"
          waitSeconds={waitSeconds}
          disabled={!isDirty}
        >
          Save tenants
        </SubmitButton>
        <ButtonLink to={to} variant="outline">
          Cancel
        </ButtonLink>
      </div>
    </form>
  );
}
