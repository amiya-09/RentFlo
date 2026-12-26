import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { useRecordNotice, type LeaseDetail } from '@/api/leases';
import { useSettings } from '@/api/settings';
import { ButtonLink } from '@/components/ButtonLink';
import { DateInput } from '@/components/DateInput';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { addDays, formatDate, todayIn } from '@/lib/dates';
import { isoDateSchema } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { plural } from '@/lib/text';
import { useFormError } from '@/lib/useFormError';
import { LeaseActionPage } from './LeaseActionPage';

// POST /leases/:id/notice: the tenants are leaving, and this is their last day.
export default function LeaseNoticePage() {
  return (
    <LeaseActionPage title="Record notice" action="RECORD_NOTICE">
      {(lease) => <NoticeForm lease={lease} />}
    </LeaseActionPage>
  );
}

const noticeSchema = z.object({ moveOutDate: isoDateSchema('Enter their last day.') });
type NoticeValues = z.infer<typeof noticeSchema>;

function NoticeForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const settings = useSettings();
  const recordNotice = useRecordNotice(lease.id);
  const to = `/leases/${lease.id}`;
  const form = useForm<NoticeValues>({
    resolver: zodResolver(noticeSchema),
    defaultValues: { moveOutDate: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, ['moveOutDate']);

  const onSubmit = form.handleSubmit(({ moveOutDate }) =>
    submit(async () => {
      const { warnings } = await recordNotice.mutateAsync({ moveOutDate });
      const state: NoticeState = {
        notice: `Recorded the notice. Their last day is ${formatDate(moveOutDate)}.`,
        warnings,
      };
      navigate(to, { state });
    }),
  );

  const days = lease.noticePeriodDays;
  // Counted from the Owner's today, as the server does; unknown until Settings has loaded.
  const earliest =
    settings.data === undefined ? null : addDays(todayIn(settings.data.timezone), days);

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
      <FieldGroup>
        <FormErrorBanner message={banner} />
        <p className="text-sm text-muted-foreground">
          Rent is billed up to their last day. The lease stays open until you end it, once they have
          left.
        </p>
        <Field data-invalid={errors.moveOutDate !== undefined}>
          <FieldLabel htmlFor="moveOutDate">Their last day</FieldLabel>
          <DateInput
            id="moveOutDate"
            aria-invalid={errors.moveOutDate !== undefined}
            {...form.register('moveOutDate')}
          />
          {days > 0 && (
            <FieldDescription>
              The lease asks for {plural(days, 'day')} of notice
              {earliest !== null && `: ${formatDate(earliest)} or later`}. An earlier day is
              allowed.
            </FieldDescription>
          )}
          <FieldError errors={[errors.moveOutDate]} />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton pending={isSubmitting} pendingText="Saving…" waitSeconds={waitSeconds}>
            Record notice
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
