import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { MoneyInput } from '@/components/MoneyInput';
import { SubmitButton } from '@/components/SubmitButton';
import { buttonVariants } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/api';
import { useFormError } from '@/lib/useFormError';
import { FLAT_FIELDS, flatSchema, type FlatInputs, type FlatValues } from './flatValues';

// Adding and editing a flat: the same fields and checks. The page decides what to send and
// where to go afterwards; `save` gets the checked values and which fields were changed.
export function FlatForm({
  defaultValues,
  save,
  submitLabel,
  pendingText,
  cancelTo,
  requireChange = false,
}: {
  defaultValues: FlatInputs;
  save: (values: FlatValues, changed: (keyof FlatValues)[]) => Promise<unknown>;
  submitLabel: string;
  pendingText: string;
  cancelTo: string;
  requireChange?: boolean; // editing: nothing changed, nothing to save
}) {
  const form = useForm<FlatInputs, unknown, FlatValues>({
    resolver: zodResolver(flatSchema),
    defaultValues,
  });
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, FLAT_FIELDS, (err) => {
    // A 409 without `details`, but about one field.
    if (err instanceof ApiError && err.code === 'FLAT_NUMBER_TAKEN') {
      form.setError('number', { type: 'server', message: err.message });
      return true;
    }
    return false;
  });
  const onSubmit = form.handleSubmit((values) =>
    submit(() =>
      save(
        values,
        FLAT_FIELDS.filter((field) => dirtyFields[field] === true),
      ),
    ),
  );

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
      <FieldGroup>
        <FormErrorBanner message={banner} />
        <Field data-invalid={errors.number !== undefined}>
          <FieldLabel htmlFor="number">Flat number</FieldLabel>
          <Input
            id="number"
            autoComplete="off"
            aria-invalid={errors.number !== undefined}
            {...form.register('number')}
          />
          <FieldError errors={[errors.number]} />
        </Field>
        <Field data-invalid={errors.bedrooms !== undefined}>
          <FieldLabel htmlFor="bedrooms">Bedrooms (optional)</FieldLabel>
          <Input
            id="bedrooms"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={errors.bedrooms !== undefined}
            {...form.register('bedrooms')}
          />
          <FieldDescription>0 for a studio.</FieldDescription>
          <FieldError errors={[errors.bedrooms]} />
        </Field>
        <Field data-invalid={errors.areaSqft !== undefined}>
          <FieldLabel htmlFor="areaSqft">Area in sq ft (optional)</FieldLabel>
          <Input
            id="areaSqft"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={errors.areaSqft !== undefined}
            {...form.register('areaSqft')}
          />
          <FieldError errors={[errors.areaSqft]} />
        </Field>
        <Field data-invalid={errors.defaultRentPaise !== undefined}>
          <FieldLabel htmlFor="defaultRentPaise">Usual monthly rent (optional)</FieldLabel>
          <MoneyInput id="defaultRentPaise" control={form.control} name="defaultRentPaise" />
          <FieldDescription>Filled in for you on a new lease.</FieldDescription>
          <FieldError errors={[errors.defaultRentPaise]} />
        </Field>
        <Field data-invalid={errors.defaultDepositPaise !== undefined}>
          <FieldLabel htmlFor="defaultDepositPaise">Usual deposit (optional)</FieldLabel>
          <MoneyInput id="defaultDepositPaise" control={form.control} name="defaultDepositPaise" />
          <FieldDescription>0 if you take no deposit.</FieldDescription>
          <FieldError errors={[errors.defaultDepositPaise]} />
        </Field>
        <Field data-invalid={errors.notes !== undefined}>
          <FieldLabel htmlFor="notes">Notes (optional)</FieldLabel>
          <Textarea
            id="notes"
            rows={3}
            aria-invalid={errors.notes !== undefined}
            {...form.register('notes')}
          />
          <FieldDescription>Only you see these.</FieldDescription>
          <FieldError errors={[errors.notes]} />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText={pendingText}
            waitSeconds={waitSeconds}
            disabled={requireChange && !isDirty}
          >
            {submitLabel}
          </SubmitButton>
          <Link to={cancelTo} className={buttonVariants({ variant: 'outline' })}>
            Cancel
          </Link>
        </div>
      </FieldGroup>
    </form>
  );
}
