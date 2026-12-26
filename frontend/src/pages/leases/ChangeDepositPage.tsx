import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import type { z } from 'zod';
import { useChangeDeposit, type LeaseDetail } from '@/api/leases';
import { ButtonLink } from '@/components/ButtonLink';
import { DetailList } from '@/components/DetailList';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/api';
import { formatPaise, parseRupeesToPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { depositChangeSchema, depositChangeText } from './depositChange';
import { LeaseActionPage } from './LeaseActionPage';
import { LeaseRefusal } from './LeaseRefusal';
import { depositChangedText } from './leaseText';

// POST /leases/:id/deposit-amount: a live lease's deposit was billed wrongly, or renegotiated.
export default function ChangeDepositPage() {
  return (
    <LeaseActionPage title="Change deposit" action="CHANGE_DEPOSIT">
      {(lease) => <DepositForm lease={lease} />}
    </LeaseActionPage>
  );
}

type Schema = ReturnType<typeof depositChangeSchema>;

// A refusal about a field goes under it; any other (a payment in progress, no answer) is
// LeaseRefusal's.
const isAboutFields = (error: unknown) => error instanceof ApiError && error.details.length > 0;

function DepositForm({ lease }: { lease: LeaseDetail }) {
  const navigate = useNavigate();
  const to = `/leases/${lease.id}`;
  const change = useChangeDeposit(lease.id);
  const form = useForm<z.input<Schema>, unknown, z.output<Schema>>({
    resolver: zodResolver(depositChangeSchema(lease.depositPaise)),
    defaultValues: { depositPaise: '', reason: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit, clear } = useFormError(
    form.setError,
    ['depositPaise', 'reason'],
    (err) => !isAboutFields(err),
  );
  const typed = parseRupeesToPaise(useWatch({ control: form.control, name: 'depositPaise' }));

  const onSubmit = form.handleSubmit((values) =>
    submit(async () => {
      const { depositChange } = await change.mutateAsync(values);
      const state: NoticeState = { notice: depositChangedText(depositChange) };
      navigate(to, { state });
    }),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-2xl">
      <FieldGroup>
        <DetailList
          items={[
            ['Deposit now', formatPaise(lease.depositPaise)],
            ['Held', formatPaise(lease.deposit?.balancePaise ?? 0)],
          ]}
        />
        <FormErrorBanner message={banner} />
        <Field data-invalid={errors.depositPaise !== undefined}>
          <FieldLabel htmlFor="depositPaise">New deposit</FieldLabel>
          <MoneyInput id="depositPaise" control={form.control} name="depositPaise" />
          {typed.ok && typed.paise !== lease.depositPaise && (
            <FieldDescription>{depositChangeText(lease, typed.paise)}</FieldDescription>
          )}
          <FieldError errors={[errors.depositPaise]} />
        </Field>
        <Field data-invalid={errors.reason !== undefined}>
          <FieldLabel htmlFor="reason">Reason</FieldLabel>
          <Textarea
            id="reason"
            rows={2}
            aria-invalid={errors.reason !== undefined}
            {...form.register('reason')}
          />
          <FieldError errors={[errors.reason]} />
        </Field>
        <LeaseRefusal
          writeError={isAboutFields(error) ? null : error}
          lease={lease}
          onChecked={clear}
        />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton pending={isSubmitting} pendingText="Changing…" waitSeconds={waitSeconds}>
            Change deposit
          </SubmitButton>
          <ButtonLink to={to} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
