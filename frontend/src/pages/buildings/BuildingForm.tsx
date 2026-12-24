import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { buttonVariants } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { applyApiError } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';
import {
  BUILDING_FIELDS,
  buildingSchema,
  type BuildingField,
  type BuildingValues,
} from './buildingValues';

// The text inputs, in order. `autoComplete` helps the browser offer saved addresses.
const INPUTS: { field: BuildingField; label: string; autoComplete: string; hint?: string }[] = [
  { field: 'name', label: 'Building name', autoComplete: 'off' },
  { field: 'addressLine1', label: 'Address', autoComplete: 'address-line1' },
  {
    field: 'addressLine2',
    label: 'Address line 2 (optional)',
    autoComplete: 'address-line2',
    hint: 'A landmark or area, if the address needs one.',
  },
  { field: 'city', label: 'City', autoComplete: 'address-level2' },
  { field: 'state', label: 'State', autoComplete: 'address-level1' },
  { field: 'pincode', label: 'PIN code', autoComplete: 'postal-code' },
];

// Adding and editing a building: the same fields and checks. The page decides what to send
// (`save` gets the checked values and the names of the fields the Owner changed) and where
// to go afterwards; a refusal it throws lands here, under its field or in the banner.
export function BuildingForm({
  defaultValues,
  save,
  submitLabel,
  pendingText,
  cancelTo,
  requireChange,
}: {
  defaultValues: BuildingValues;
  save: (values: BuildingValues, changed: BuildingField[]) => Promise<unknown>;
  submitLabel: string;
  pendingText: string;
  cancelTo: string;
  requireChange: boolean; // editing: nothing changed, nothing to save
}) {
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const waitSeconds = useRetryAfter(submitError);

  const form = useForm<BuildingValues>({
    resolver: zodResolver(buildingSchema),
    defaultValues,
  });
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    setBanner(null);
    try {
      await save(
        values,
        BUILDING_FIELDS.filter((field) => dirtyFields[field] === true),
      );
    } catch (err) {
      setSubmitError(err);
      setBanner(applyApiError(err, form.setError, BUILDING_FIELDS));
    }
  });

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate className="max-w-xl">
      <FieldGroup>
        <FormErrorBanner message={banner} />
        {INPUTS.map(({ field, label, autoComplete, hint }) => (
          <Field key={field} data-invalid={errors[field] !== undefined}>
            <FieldLabel htmlFor={field}>{label}</FieldLabel>
            <Input
              id={field}
              autoComplete={autoComplete}
              aria-invalid={errors[field] !== undefined}
              {...form.register(field)}
            />
            {hint !== undefined && <FieldDescription>{hint}</FieldDescription>}
            <FieldError errors={[errors[field]]} />
          </Field>
        ))}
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
