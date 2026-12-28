import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { forgetSession } from '@/lib/session';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { TEST_OWNER, TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';

const NO_SESSION = refusal(401, 'SESSION_EXPIRED', 'Your session has ended. Please log in again.');

function renderLogin(route = '/login') {
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route, auth: 'refresh' },
  );
}

async function fillAndSubmit(
  user: ReturnType<typeof renderLogin>['user'],
  email = 'owner@example.com',
  password = 'correct horse',
) {
  if (email !== '') await user.type(screen.getByLabelText('Email'), email);
  if (password !== '') await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Log in' }));
}

beforeEach(() => {
  forgetSession();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LoginPage', () => {
  it('shows "Checking your session…" until the refresh answers, then the form', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': NO_SESSION });

    renderLogin();

    expect(screen.getByText('Checking your session…')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeInTheDocument();
    expect(screen.queryByText('Your session has ended. Please log in again.')).toBeNull();
  });

  it('checks the fields before sending anything', async () => {
    const api = mockApi({ 'POST /api/v1/auth/refresh': NO_SESSION });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await user.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Enter your email address.')).toBeInTheDocument();
    expect(screen.getByText('Enter your password.')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Email'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();

    expect(api.requests.map((r) => r.path)).toEqual(['/api/v1/auth/refresh']);
  });

  it('logs in with the trimmed email and goes to the page that sent us here', async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': sessionReply(TEST_OWNER),
    });
    const { user } = renderLogin('/login?from=%2Fno-such-page%3Fx%3D1');
    await screen.findByLabelText('Email');

    await fillAndSubmit(user, '  owner@example.com ');

    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/no-such-page?x=1');
    expect(api.requests[1]?.body).toEqual({
      email: 'owner@example.com',
      password: 'correct horse',
    });
  });

  it.each(['/login', '/login?from=%2F%2Fevil.example', '/login?from=https%3A%2F%2Fevil.example'])(
    'goes Home when there is no safe page to return to (%s)',
    async (route) => {
      mockApi({
        'POST /api/v1/auth/refresh': NO_SESSION,
        'POST /api/v1/auth/login': sessionReply(TEST_OWNER),
      });
      const { user } = renderLogin(route);
      await screen.findByLabelText('Email');

      await fillAndSubmit(user);

      expect(await screen.findByRole('heading', { name: 'Welcome, Asha Owner' })).toBeVisible();
      expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/);
    },
  );

  it("a wrong password shows the server's message, and nothing refreshes", async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': refusal(401, 'INVALID_CREDENTIALS', 'Incorrect email or password'),
    });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await fillAndSubmit(user);

    expect(await screen.findByText('Incorrect email or password')).toBeInTheDocument();
    expect(api.requests.map((r) => r.path)).toEqual(['/api/v1/auth/refresh', '/api/v1/auth/login']);
    expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled();
  });

  it('a disabled login shows its own message', async () => {
    mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': refusal(
        403,
        'LOGIN_DISABLED',
        'This account has been disabled. Contact the owner.',
      ),
    });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await fillAndSubmit(user);

    expect(
      await screen.findByText('This account has been disabled. Contact the owner.'),
    ).toBeInTheDocument();
  });

  it("the server's field details land under their fields", async () => {
    mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': {
        status: 400,
        body: {
          error: {
            message: 'Validation failed',
            details: [{ path: ['email'], message: 'Invalid email address' }],
          },
        },
      },
    });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await fillAndSubmit(user);

    expect(await screen.findByText('Invalid email address')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Validation failed')).toBeNull();
  });

  it('429: the button counts Retry-After down, then can be used again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true }); // real time still moves, for user-event
    mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': {
        status: 429,
        headers: { 'Retry-After': '3' },
        body: {
          error: { message: 'Too many login attempts. Try again later.', code: 'RATE_LIMITED' },
        },
      },
    });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await fillAndSubmit(user);

    const button = await screen.findByRole('button', { name: 'Try again in 3 s' });
    expect(button).toBeDisabled();
    expect(screen.getByText('Too many login attempts. Try again later.')).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByRole('button', { name: /^Try again in [12] s$/ })).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled();
  });

  it('no answer from the server says so', async () => {
    mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': { networkError: true },
    });
    const { user } = renderLogin();
    await screen.findByLabelText('Email');

    await fillAndSubmit(user);

    expect(
      await screen.findByText("Couldn't reach the server. Check your connection and try again."),
    ).toBeInTheDocument();
  });

  it.each([
    ['/login', '/my'],
    ['/login?from=%2Fmy%3Fx%3D1', '/my?x=1'],
    ['/login?from=%2Fleases%2Fl1', '/my'], // the Owner's side
  ])('a tenant is taken to the portal (%s → %s)', async (route, lands) => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': sessionReply(TEST_TENANT),
    });
    const { user } = renderLogin(route);
    await screen.findByLabelText('Email');

    await fillAndSubmit(user, 'priya@example.com');

    expect(await screen.findByRole('heading', { name: 'Welcome, Priya Sharma' })).toBeVisible();
    expect(screen.getByTestId('location').textContent).toBe(lands);
    expect(api.requests.map((r) => r.path)).not.toContain('/api/v1/auth/logout');
  });

  it("the Owner isn't taken to a tenant's address", async () => {
    mockApi({
      'POST /api/v1/auth/refresh': NO_SESSION,
      'POST /api/v1/auth/login': sessionReply(TEST_OWNER),
    });
    const { user } = renderLogin('/login?from=%2Fmy%2Finvoices');
    await screen.findByLabelText('Email');
    await fillAndSubmit(user);
    expect(await screen.findByRole('heading', { name: 'Welcome, Asha Owner' })).toBeVisible();
    expect(screen.getByTestId('location').textContent).toBe('/');
  });

  it('leads to the page for a forgotten password', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': NO_SESSION });
    const { user } = renderLogin();
    await user.click(await screen.findByRole('link', { name: 'Forgot your password?' }));
    expect(await screen.findByRole('heading', { name: 'Forgot your password?' })).toBeVisible();
  });

  it('an Owner who is already logged in is sent on at once', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER) });

    renderLogin('/login?from=%2Fstatus-of-nothing');

    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/status-of-nothing');
  });
});
