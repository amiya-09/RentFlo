import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router-dom';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { NewPasswordFields } from '@/components/NewPasswordFields';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FieldGroup } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { isUnsure, newPasswordSchema, type NewPassword } from '@/lib/forms';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { useLinkToken } from '@/lib/useLinkToken';

// Public: a tenant opens this from their invite email, chooses a password and is logged in.
export default function AcceptInvitePage() {
  const token = useLinkToken();
  if (token === null) {
    return (
      <FullPageMessage title="Open the link from your email">
        <p>
          This page needs the link in your invite. Open it again from the email, or ask the owner to
          send a new one.
        </p>
      </FullPageMessage>
    );
  }
  // `key`: another link starts another form.
  return <PasswordForm key={token} token={token} />;
}

function PasswordForm({ token }: { token: string }) {
  const { state, acceptInvite } = useAuth();
  const navigate = useNavigate();
  // The last try got no answer, or a 5xx. The server saves the password first and logs in
  // after, so it may well be set, and then the link is used up: "ask for a new invite"
  // would be wrong advice (the owner can't send one to a tenant with a password).
  const [maybeSaved, setMaybeSaved] = useState(false);

  const form = useForm<NewPassword>({
    resolver: zodResolver(newPasswordSchema),
    defaultValues: { password: '', repeat: '' },
  });
  const { banner, waitSeconds, submit } = useFormError(form.setError, ['password'], (err) => {
    if (isUnsure(err)) {
      setMaybeSaved(true);
      return true;
    }
    return maybeSaved && err instanceof ApiError && err.code === 'INVALID_INVITE';
  });

  const onSubmit = form.handleSubmit(({ password }) =>
    submit(async () => {
      await acceptInvite(token, password);
      const notice = 'Your password is set, and you are logged in.';
      navigate('/my', { replace: true, state: { notice } satisfies NoticeState });
    }),
  );

  return (
    <FullPageMessage title="Choose your password">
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
          <FormErrorBanner message={banner} />
          {maybeSaved && (
            <Alert variant="destructive">
              <AlertDescription>
                <p>
                  We couldn't tell whether your password was saved. Before asking for a new invite,
                  try to{' '}
                  <Link to="/login" className="underline">
                    log in with it
                  </Link>
                  .
                </p>
              </AlertDescription>
            </Alert>
          )}
          <NewPasswordFields form={form} />
          <SubmitButton
            pending={form.formState.isSubmitting}
            pendingText="Saving…"
            waitSeconds={waitSeconds}
            // The page load's session check uses the same cookie this request replaces.
            disabled={state.status === 'checking'}
          >
            Set password
          </SubmitButton>
        </FieldGroup>
      </form>
    </FullPageMessage>
  );
}
