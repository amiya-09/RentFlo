import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ApiError, NetworkError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { AuthUser } from '@/lib/session';
import { useFormError } from '@/lib/useFormError';

// The token of an invite link, `/accept-invite#token=…`. It's after the # because browsers
// never send that part to any server, so it stays out of access logs and Referer headers.
function tokenIn(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return token === '' ? null : token;
}

// Public: a tenant opens this from their invite email and chooses a password.
export default function AcceptInvitePage() {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const [token, setToken] = useState(() => tokenIn(hash));
  const [accepted, setAccepted] = useState<AuthUser | null>(null);

  // Another invite link opened in this same tab changes only the part after the #, which
  // doesn't reload the page. (Set while rendering, as ConfirmDialog does.)
  const fromHash = tokenIn(hash);
  if (fromHash !== null && fromHash !== token) {
    setToken(fromHash);
    setAccepted(null);
  }

  // Read once, then taken out of the address bar and this history entry, so it isn't left
  // for a screenshot, a copied link or the Back button. `replace` makes the router call
  // history.replaceState: no new entry, no reload.
  useEffect(() => {
    if (hash !== '') {
      navigate('/accept-invite', { replace: true });
    }
  }, [hash, navigate]);

  if (accepted !== null) {
    return (
      <FullPageMessage title="Your password is set">
        <p>
          Thank you, {accepted.name}. You'll log in as <strong>{accepted.email}</strong> once the
          tenant portal opens.
        </p>
      </FullPageMessage>
    );
  }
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
  return <PasswordForm key={token} token={token} onAccepted={setAccepted} />;
}

// Length only, as the backend: rules such as "one digit, one symbol" push people to
// predictable passwords. Not trimmed: a space is a character like any other.
const passwordSchema = z
  .object({
    password: z.string().min(12, 'Use at least 12 characters.').max(128, 'At most 128 characters.'),
    repeat: z.string(),
  })
  .refine((values) => values.repeat === values.password, {
    path: ['repeat'],
    error: "The two passwords don't match.",
  });

type PasswordInputs = z.infer<typeof passwordSchema>;

function PasswordForm({
  token,
  onAccepted,
}: {
  token: string;
  onAccepted: (user: AuthUser) => void;
}) {
  const { state, acceptInvite } = useAuth();
  // The last try got no answer, or a 5xx. The server saves the password first and logs in
  // after, so it may well be set, and then the link is used up: "ask for a new invite"
  // would be wrong advice (the owner can't send one to a tenant with a password).
  const [maybeSaved, setMaybeSaved] = useState(false);

  const form = useForm<PasswordInputs>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { password: '', repeat: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, waitSeconds, submit } = useFormError(form.setError, ['password'], (err) => {
    if (err instanceof NetworkError || (err instanceof ApiError && err.status >= 500)) {
      setMaybeSaved(true);
      return true;
    }
    return maybeSaved && err instanceof ApiError && err.code === 'INVALID_INVITE';
  });

  const onSubmit = form.handleSubmit(({ password }) =>
    submit(async () => onAccepted(await acceptInvite(token, password))),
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
          <Field data-invalid={errors.password !== undefined}>
            <FieldLabel htmlFor="password">New password</FieldLabel>
            <Input
              id="password"
              type="password"
              autoComplete="new-password"
              aria-invalid={errors.password !== undefined}
              {...form.register('password', { deps: ['repeat'] })}
            />
            <FieldDescription>
              At least 12 characters. A few unrelated words work well.
            </FieldDescription>
            <FieldError errors={[errors.password]} />
          </Field>
          <Field data-invalid={errors.repeat !== undefined}>
            <FieldLabel htmlFor="repeat">The same password again</FieldLabel>
            <Input
              id="repeat"
              type="password"
              autoComplete="new-password"
              aria-invalid={errors.repeat !== undefined}
              {...form.register('repeat')}
            />
            <FieldError errors={[errors.repeat]} />
          </Field>
          <SubmitButton
            pending={isSubmitting}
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
