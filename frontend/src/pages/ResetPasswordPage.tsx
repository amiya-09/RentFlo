import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { NewPasswordFields } from '@/components/NewPasswordFields';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FieldGroup } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { isUnsure, newPasswordSchema, type NewPassword } from '@/lib/forms';
import { useFormError } from '@/lib/useFormError';
import { useLinkToken } from '@/lib/useLinkToken';

// Public: the link from a "forgot password" email, for the Owner and for tenants.
export default function ResetPasswordPage() {
  const token = useLinkToken();
  if (token === null) {
    return (
      <FullPageMessage title="Open the link from your email">
        <p>This page needs the link we sent you. Open it again from the email, or get a new one.</p>
        <ButtonLink to="/forgot-password" variant="outline">
          Send me a new link
        </ButtonLink>
      </FullPageMessage>
    );
  }
  // `key`: another link starts another form.
  return <PasswordForm key={token} token={token} />;
}

function PasswordForm({ token }: { token: string }) {
  const { state, resetPassword } = useAuth();
  const [done, setDone] = useState(false);
  // No answer, or a 5xx: the password may be saved, and then the link is used up. So a later
  // "this link is invalid" would send them for a new link they may not need.
  const [maybeSaved, setMaybeSaved] = useState(false);

  const form = useForm<NewPassword>({
    resolver: zodResolver(newPasswordSchema),
    defaultValues: { password: '', repeat: '' },
  });
  const { banner, error, waitSeconds, submit } = useFormError(
    form.setError,
    ['password'],
    (err) => {
      if (isUnsure(err)) {
        setMaybeSaved(true);
        return true;
      }
      return maybeSaved && isUsedUp(err);
    },
  );

  const onSubmit = form.handleSubmit(({ password }) =>
    submit(async () => {
      await resetPassword(token, password);
      setDone(true);
    }),
  );

  if (done) {
    return (
      <FullPageMessage title="Password changed">
        <p role="status">You've been logged out everywhere. Log in with the new password.</p>
        <ButtonLink to="/login">Log in</ButtonLink>
      </FullPageMessage>
    );
  }
  return (
    <FullPageMessage title="Choose a new password">
      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <FieldGroup>
          {state.status === 'signedIn' && (
            <Alert>
              <AlertDescription>
                You're logged in here as {state.user.name}. Setting this password logs you out in
                this browser.
              </AlertDescription>
            </Alert>
          )}
          <FormErrorBanner message={banner}>
            {isUsedUp(error) && (
              <div className="mt-2">
                <ButtonLink to="/forgot-password" variant="outline" size="sm">
                  Send me a new link
                </ButtonLink>
              </div>
            )}
          </FormErrorBanner>
          {maybeSaved && (
            <Alert variant="destructive">
              <AlertDescription>
                <p>
                  We couldn't tell whether your new password was saved. Try to{' '}
                  <Link to="/login" className="underline">
                    log in with it
                  </Link>{' '}
                  first.
                </p>
              </AlertDescription>
            </Alert>
          )}
          <NewPasswordFields form={form} />
          <SubmitButton
            pending={form.formState.isSubmitting}
            pendingText="Saving…"
            waitSeconds={waitSeconds}
            // The page load's session check uses the same cookie this request takes away.
            disabled={state.status === 'checking'}
          >
            Change password
          </SubmitButton>
        </FieldGroup>
      </form>
    </FullPageMessage>
  );
}

function isUsedUp(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'INVALID_RESET_LINK';
}
