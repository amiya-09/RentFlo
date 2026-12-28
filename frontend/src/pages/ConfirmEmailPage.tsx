import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { z } from 'zod';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { PasswordField } from '@/components/PasswordField';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FieldGroup } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { homeOf, useAuth } from '@/lib/auth';
import { isUnsure } from '@/lib/forms';
import { confirmEmail } from '@/lib/session';
import { useFormError } from '@/lib/useFormError';
import { useLinkToken } from '@/lib/useLinkToken';

const schema = z.object({
  password: z.string().min(1, 'Enter your password.').max(128, 'At most 128 characters.'),
});

// Public: the link sent to a tenant's new email address, after the Owner changed it. The link
// shows they read that address, the password that it's their account. It logs nobody out.
export default function ConfirmEmailPage() {
  const token = useLinkToken();
  if (token === null) {
    return (
      <FullPageMessage title="Open the link from your email">
        <p>
          This page needs the link we sent to your new address. Open it again from the email, or ask
          the owner to change your address again.
        </p>
      </FullPageMessage>
    );
  }
  // `key`: another link starts another form.
  return <ConfirmForm key={token} token={token} />;
}

function ConfirmForm({ token }: { token: string }) {
  const { state } = useAuth();
  const [done, setDone] = useState(false);
  const [maybeSaved, setMaybeSaved] = useState(false); // no answer, or a 5xx

  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { password: '' },
  });
  const { banner, waitSeconds, submit } = useFormError(form.setError, ['password'], (err) => {
    if (isUnsure(err)) {
      setMaybeSaved(true);
      return true;
    }
    // Used up, perhaps by the try we heard nothing about.
    return maybeSaved && err instanceof ApiError && err.code === 'INVALID_EMAIL_LINK';
  });

  const onSubmit = form.handleSubmit(({ password }) =>
    submit(async () => {
      await confirmEmail(token, password);
      setDone(true);
    }),
  );

  if (done) {
    return (
      <FullPageMessage title="Your new email address is confirmed">
        <p role="status">From now on, log in with the new address. Your password is the same.</p>
        {state.status === 'signedIn' ? (
          <ButtonLink to={homeOf(state.user.role)}>Go to Home</ButtonLink>
        ) : (
          <ButtonLink to="/login">Log in</ButtonLink>
        )}
      </FullPageMessage>
    );
  }
  return (
    <FullPageMessage title="Confirm your new email address">
      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <FieldGroup>
          <FormErrorBanner message={banner} />
          {maybeSaved && (
            <Alert variant="destructive">
              <AlertDescription>
                <p>
                  We couldn't tell whether your new address was confirmed. Try to{' '}
                  <Link to="/login" className="underline">
                    log in with your new address
                  </Link>{' '}
                  first.
                </p>
              </AlertDescription>
            </Alert>
          )}
          <PasswordField
            label="Your current password"
            autoComplete="current-password"
            error={form.formState.errors.password}
            {...form.register('password')}
          />
          <SubmitButton
            pending={form.formState.isSubmitting}
            pendingText="Confirming…"
            waitSeconds={waitSeconds}
          >
            Confirm the address
          </SubmitButton>
        </FieldGroup>
      </form>
    </FullPageMessage>
  );
}
