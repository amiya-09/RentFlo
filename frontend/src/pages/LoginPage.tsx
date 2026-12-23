import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Navigate, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { FullPageMessage } from '@/components/FullPageMessage';
import { NotOwnerNotice } from '@/components/NotOwnerNotice';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { safeFrom, useAuth } from '@/lib/auth';
import { applyApiError } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';

// The backend's rules (auth.schemas.ts), checked before sending so a typo is caught at once.
// The server checks again; its answer is shown the same way (applyApiError).
const loginSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'Enter your email address.')
    .max(254, 'That email address is too long.')
    .pipe(z.email('Enter a valid email address.')),
  password: z.string().min(1, 'Enter your password.').max(128, 'At most 128 characters.'),
});

type LoginForm = z.infer<typeof loginSchema>;

const NOT_OWNER_MESSAGE =
  "That's a tenant account. This is the Owner's app; the tenant portal will be at its own address.";

export default function LoginPage() {
  const { state, login } = useAuth();
  const [params] = useSearchParams();
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const waitSeconds = useRetryAfter(submitError);

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const { errors, isSubmitting } = form.formState;

  if (state.status === 'checking') {
    return <FullPageMessage title="Checking your session…" />;
  }
  if (state.status === 'signedIn') {
    return state.user.role === 'OWNER' ? (
      <Navigate to={safeFrom(params.get('from'))} replace />
    ) : (
      <NotOwnerNotice />
    );
  }

  const onSubmit = form.handleSubmit(async ({ email, password }) => {
    setSubmitError(null);
    setBanner(null);
    try {
      // On success AuthProvider's state becomes signedIn and the <Navigate> above runs.
      if ((await login(email, password)) === 'NOT_OWNER') {
        setBanner(NOT_OWNER_MESSAGE);
      }
    } catch (err) {
      setSubmitError(err);
      setBanner(applyApiError(err, form.setError, ['email', 'password']));
    }
  });

  return (
    <main className="mx-auto flex min-h-screen max-w-sm items-center p-4">
      <Card className="w-full">
        <CardHeader>
          {/* A real heading inside: shadcn's CardTitle is a <div>, which screen readers don't list as one. */}
          <CardTitle>
            <h1>Log in to RentFlo</h1>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void onSubmit(e)} noValidate>
            <FieldGroup>
              {state.status === 'signedOut' && state.sessionEnded && banner === null && (
                <Alert>
                  <AlertDescription>Your session has ended. Please log in again.</AlertDescription>
                </Alert>
              )}
              {banner !== null && (
                <Alert variant="destructive">
                  <AlertDescription>{banner}</AlertDescription>
                </Alert>
              )}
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
              <Field data-invalid={errors.password !== undefined}>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  aria-invalid={errors.password !== undefined}
                  {...form.register('password')}
                />
                <FieldError errors={[errors.password]} />
              </Field>
              <Button type="submit" disabled={isSubmitting || waitSeconds > 0}>
                {waitSeconds > 0
                  ? `Try again in ${waitSeconds} s`
                  : isSubmitting
                    ? 'Logging in…'
                    : 'Log in'}
              </Button>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
