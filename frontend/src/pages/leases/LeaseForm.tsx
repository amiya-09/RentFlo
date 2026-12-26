import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import type { FlatListItem } from '@/api/property';
import { ButtonLink } from '@/components/ButtonLink';
import { DateInput } from '@/components/DateInput';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { isIsoDate, termEnd, termLength } from '@/lib/dates';
import { useFormError } from '@/lib/useFormError';
import { FlatSelect } from './FlatSelect';
import {
  LEASE_FIELDS,
  leaseSchema,
  TERM_FIELDS,
  usualAmountsOf,
  type LeaseInputs,
  type LeaseValues,
  type TermField,
} from './leaseValues';
import { RosterPicker } from './RosterPicker';

// Adding and editing a draft lease. `flats` given (adding): the flat and the tenants are
// chosen here too. Left out (editing): only the terms; a lease never changes flat, and its
// tenants have a page of their own.
export function LeaseForm({
  defaultValues,
  flats,
  save,
  submitLabel,
  pendingText,
  cancelTo,
}: {
  defaultValues: LeaseInputs;
  flats?: FlatListItem[];
  save: (values: LeaseValues, changedTerms: TermField[]) => Promise<unknown>;
  submitLabel: string;
  pendingText: string;
  cancelTo: string;
}) {
  const form = useForm<LeaseInputs, unknown, LeaseValues>({
    resolver: zodResolver(leaseSchema),
    defaultValues,
  });
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, LEASE_FIELDS);
  const [flatId, primaryTenantId, coTenantIds, startDate, endDate] = useWatch({
    control: form.control,
    name: ['flatId', 'primaryTenantId', 'coTenantIds', 'startDate', 'endDate'],
  });

  // Another flat: its usual rent and deposit fill in, except an amount the Owner has typed.
  // resetField makes the new amount the field's starting point, so it doesn't count as typed.
  function chooseFlat(id: string) {
    form.setValue('flatId', id, { shouldDirty: true });
    form.clearErrors('flatId');
    const usual = usualAmountsOf(flats?.find((flat) => flat.id === id));
    for (const field of ['monthlyRentPaise', 'depositPaise'] as const) {
      if (dirtyFields[field] !== true) {
        form.resetField(field, { defaultValue: usual[field] });
      }
    }
  }

  const hasStart = isIsoDate(startDate);
  const length = hasStart && isIsoDate(endDate) ? termLength(startDate, endDate) : null;

  const onSubmit = form.handleSubmit((values) =>
    submit(() =>
      save(
        values,
        TERM_FIELDS.filter((field) => dirtyFields[field] === true),
      ),
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
      <FieldGroup>
        <FormErrorBanner message={banner} />
        {flats !== undefined && (
          <>
            <Field data-invalid={errors.flatId !== undefined}>
              <FieldLabel htmlFor="flatId">Flat</FieldLabel>
              <FlatSelect
                id="flatId"
                flats={flats}
                value={flatId}
                onChange={chooseFlat}
                invalid={errors.flatId !== undefined}
              />
              <FieldError errors={[errors.flatId]} />
            </Field>
            <RosterPicker
              roster={{ primaryTenantId, coTenantIds }}
              errors={errors}
              onChange={(roster) => {
                form.setValue('primaryTenantId', roster.primaryTenantId, { shouldDirty: true });
                form.setValue('coTenantIds', roster.coTenantIds, { shouldDirty: true });
                form.clearErrors(['primaryTenantId', 'coTenantIds']);
              }}
            />
          </>
        )}
        <Field data-invalid={errors.startDate !== undefined}>
          <FieldLabel htmlFor="startDate">First day</FieldLabel>
          <DateInput
            id="startDate"
            aria-invalid={errors.startDate !== undefined}
            {...form.register('startDate')}
          />
          <FieldError errors={[errors.startDate]} />
        </Field>
        <Field data-invalid={errors.endDate !== undefined}>
          <FieldLabel htmlFor="endDate">Last day</FieldLabel>
          <div className="flex gap-2">
            <DateInput
              id="endDate"
              aria-invalid={errors.endDate !== undefined}
              {...form.register('endDate')}
            />
            {[11, 12].map((months) => (
              <Button
                key={months}
                type="button"
                variant="outline"
                disabled={!hasStart}
                onClick={() =>
                  form.setValue('endDate', termEnd(startDate, months), {
                    shouldDirty: true,
                    shouldValidate: errors.endDate !== undefined,
                  })
                }
              >
                {months} months
              </Button>
            ))}
          </div>
          {length !== null && <FieldDescription>{length}, both days included.</FieldDescription>}
          <FieldError errors={[errors.endDate]} />
        </Field>
        <Field data-invalid={errors.monthlyRentPaise !== undefined}>
          <FieldLabel htmlFor="monthlyRentPaise">Monthly rent</FieldLabel>
          <MoneyInput id="monthlyRentPaise" control={form.control} name="monthlyRentPaise" />
          <FieldError errors={[errors.monthlyRentPaise]} />
        </Field>
        <Field data-invalid={errors.depositPaise !== undefined}>
          <FieldLabel htmlFor="depositPaise">Deposit</FieldLabel>
          <MoneyInput id="depositPaise" control={form.control} name="depositPaise" />
          <FieldDescription>0 if you take no deposit.</FieldDescription>
          <FieldError errors={[errors.depositPaise]} />
        </Field>
        <Field data-invalid={errors.noticePeriodDays !== undefined}>
          <FieldLabel htmlFor="noticePeriodDays">Notice period in days</FieldLabel>
          <Input
            id="noticePeriodDays"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={errors.noticePeriodDays !== undefined}
            {...form.register('noticePeriodDays')}
          />
          <FieldError errors={[errors.noticePeriodDays]} />
        </Field>
        <Field data-invalid={errors.terms !== undefined}>
          <FieldLabel htmlFor="terms">Other terms (optional)</FieldLabel>
          <Textarea
            id="terms"
            rows={4}
            aria-invalid={errors.terms !== undefined}
            {...form.register('terms')}
          />
          <FieldDescription>The tenants see these too.</FieldDescription>
          <FieldError errors={[errors.terms]} />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText={pendingText}
            waitSeconds={waitSeconds}
            disabled={flats === undefined && !isDirty}
          >
            {submitLabel}
          </SubmitButton>
          <ButtonLink to={cancelTo} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
