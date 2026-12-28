import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { FullPageMessage } from '@/components/FullPageMessage';
import { SubmitButton } from '@/components/SubmitButton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { landingFor, useAuth } from '@/lib/auth';
import { applyApiError, emailSchema } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';

// The backend's rules (auth.schemas.ts), checked before sending so a typo is caught at once.
// The server checks again; its answer is shown the same way (applyApiError).
const loginSchema = z.object({
  email: emailSchema('Enter your email address.'),
  password: z.string().min(1, 'Enter your password.').max(128, 'At most 128 characters.'),
});

type LoginForm = z.infer<typeof loginSchema>;

// One login page for both sides of the app: the account decides which side it leads to.
export default function LoginPage() {
  const { state, login } = useAuth();
  const [params] = useSearchParams();
  const location = useLocation();
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const waitSeconds = useRetryAfter(submitError);

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const ended =
    (state.status === 'signedOut' && state.why === 'sessionEnded') ||
    saysSessionEnded(location.state);

  if (state.status === 'checking') {
    return <FullPageMessage title="Checking your session…" />;
  }
  if (state.status === 'signedIn') {
    return <Navigate to={landingFor(state.user.role, params.get('from'))} replace />;
  }

  const onSubmit = form.handleSubmit(async ({ email, password }) => {
    setSubmitError(null);
    setBanner(null);
    try {
      // On success AuthProvider's state becomes signedIn and the <Navigate> above runs.
      await login(email, password);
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
              {ended && banner === null && (
                <Alert>
                  <AlertDescription>Your session has ended. Please log in again.</AlertDescription>
                </Alert>
              )}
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
              <SubmitButton
                pending={isSubmitting}
                pendingText="Logging in…"
                waitSeconds={waitSeconds}
              >
                Log in
              </SubmitButton>
              <p className="text-center text-sm">
                <Link to="/forgot-password" className="underline">
                  Forgot your password?
                </Link>
              </p>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}

// From RequireRole. `unknown`, so it's checked (lib/routeNotice.ts says why).
function saysSessionEnded(state: unknown): boolean {
  return typeof state === 'object' && state !== null && 'sessionEnded' in state;
}
