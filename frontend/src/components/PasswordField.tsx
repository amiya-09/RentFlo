import type { ComponentProps } from 'react';
import type { FieldError as FormFieldError } from 'react-hook-form';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

// One password input with its label, hint and error. Pass React Hook Form's register(…) in with
// the rest: it gives the name, the ref and the handlers. The field's name is its id too.
export function PasswordField({
  label,
  description,
  error,
  name,
  ...input
}: Omit<ComponentProps<'input'>, 'type' | 'id' | 'name'> & {
  name: string;
  label: string;
  description?: string;
  error: FormFieldError | undefined;
}) {
  const describedBy = [
    description === undefined ? '' : `${name}-hint`,
    error === undefined ? '' : `${name}-error`,
  ]
    .join(' ')
    .trim();
  return (
    <Field data-invalid={error !== undefined}>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input
        id={name}
        name={name}
        type="password"
        aria-invalid={error !== undefined}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        {...input}
      />
      {description !== undefined && (
        <FieldDescription id={`${name}-hint`}>{description}</FieldDescription>
      )}
      <FieldError id={`${name}-error`} errors={[error]} />
    </Field>
  );
}
