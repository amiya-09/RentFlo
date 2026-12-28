import type { UseFormReturn } from 'react-hook-form';
import { PasswordField } from '@/components/PasswordField';
import type { NewPassword } from '@/lib/forms';

// "New password" and "The same password again", for a form with newPasswordSchema (lib/forms.ts).
export function NewPasswordFields({ form }: { form: UseFormReturn<NewPassword> }) {
  const { errors } = form.formState;
  return (
    <>
      <PasswordField
        label="New password"
        description="At least 12 characters. A few unrelated words work well."
        autoComplete="new-password"
        error={errors.password}
        // `deps`: typing here checks the repeat again too.
        {...form.register('password', { deps: ['repeat'] })}
      />
      <PasswordField
        label="The same password again"
        autoComplete="new-password"
        error={errors.repeat}
        {...form.register('repeat')}
      />
    </>
  );
}
