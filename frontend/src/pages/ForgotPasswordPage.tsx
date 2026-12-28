import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { z } from 'zod';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { emailSchema } from '@/lib/forms';
import { requestPasswordReset } from '@/lib/session';
import { useFormError } from '@/lib/useFormError';

const schema = z.object({ email: emailSchema('Enter your email address.') });

// Public: asks for a link to choose a new password. The API's answer is the same whether the
// address has an account or not, so nobody can use this page to find out who lives here.
export default function ForgotPasswordPage() {
  const [answer, setAnswer] = useState<string | null>(null);
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { email: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, ['email']);

  const onSubmit = form.handleSubmit(({ email }) =>
    submit(async () => setAnswer(await requestPasswordReset(email))),
  );

  if (answer !== null) {
    return (
      <FullPageMessage title="Check your email">
        <p role="status">{answer}</p>
        <BackToLogin />
      </FullPageMessage>
    );
  }
  return (
    <FullPageMessage title="Forgot your password?">
      <p>We'll email you a link to choose a new one.</p>
      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <FieldGroup>
          <FormErrorBanner message={banner} />
          <Field data-invalid={errors.email !== undefined}>
            <FieldLabel htmlFor="email">Email</FieldLabel>
            <Input
              id="email"
              type="email"
              autoComplete="username"
              aria-invalid={errors.email !== undefined}
              {...form.register('email')}
            />
            <FieldError errors={[errors.email]} />
          </Field>
          <SubmitButton pending={isSubmitting} pendingText="Sending…" waitSeconds={waitSeconds}>
            Send me a link
          </SubmitButton>
        </FieldGroup>
      </form>
      <BackToLogin />
    </FullPageMessage>
  );
}

function BackToLogin() {
  return (
    <p className="text-sm">
      <Link to="/login" className="underline">
        Back to log in
      </Link>
    </p>
  );
}
