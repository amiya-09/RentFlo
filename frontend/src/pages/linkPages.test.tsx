import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { type UserEvent } from '@testing-library/user-event';
import { StrictMode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import App from '@/App';
import { AuthProvider } from '@/components/AuthProvider';
import { forgetSession, getAccessToken } from '@/lib/session';
import { mockApi } from '@/test/mockApi';
import { fieldOf } from '@/test/queries';
import { TEST_OWNER, TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';

// The pages behind our emails: /reset-password and /confirm-email, and /forgot-password, which
// asks for one.

const REFRESH = 'POST /api/v1/auth/refresh';
const FORGOT = 'POST /api/v1/auth/password/forgot';
const RESET = 'POST /api/v1/auth/password/reset';
const CONFIRM = 'POST /api/v1/auth/email/confirm';
const NO_SESSION = refusal(401, 'SESSION_EXPIRED');
const PASSWORD = 'four unrelated words';

async function open(route: string, routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [REFRESH]: NO_SESSION, ...routes });
  const view = renderWithApp(<App />, { route, auth: 'refresh' });
  await waitFor(() => expect(api.requests).toHaveLength(1));
  return { api, ...view };
}

const sent = (api: ReturnType<typeof mockApi>, end: string) =>
  api.requests.filter((r) => r.path.endsWith(end)).map((r) => r.body);

beforeEach(() => forgetSession());

describe('Forgot your password?', () => {
  it("sends the email and shows the API's answer, whoever it was", async () => {
    const { api, user } = await open('/forgot-password', {
      [FORGOT]: { body: { message: "If this email has an account, we've sent it a link." } },
    });
    await user.type(screen.getByLabelText('Email'), ' priya@example.com ');
    await user.click(screen.getByRole('button', { name: 'Send me a link' }));

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('If this email has an account');
    expect(sent(api, '/forgot')).toEqual([{ email: 'priya@example.com' }]);
    expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');
  });

  it('checks the address first, and counts down after too many', async () => {
    const { api, user } = await open('/forgot-password', {
      [FORGOT]: { ...refusal(429, 'RATE_LIMITED', 'Too many.'), headers: { 'Retry-After': '30' } },
    });
    await user.click(screen.getByRole('button', { name: 'Send me a link' }));
    expect(await screen.findByText('Enter your email address.')).toBeVisible();
    expect(sent(api, '/forgot')).toEqual([]);

    await user.type(screen.getByLabelText('Email'), 'priya@example.com');
    await user.click(screen.getByRole('button', { name: 'Send me a link' }));
    expect(await screen.findByText('Too many.')).toBeVisible();
    expect(screen.getByRole('button', { name: /^Try again in \d+ s$/ })).toBeDisabled();
  });
});

describe('Choose a new password', () => {
  const LINK = '/reset-password#token=tok-1';

  async function setPassword(user: UserEvent, password = PASSWORD, repeat = password) {
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Change password' })).toBeEnabled(),
    );
    await user.type(screen.getByLabelText('New password'), password);
    await user.type(screen.getByLabelText('The same password again'), repeat);
    await user.click(screen.getByRole('button', { name: 'Change password' }));
  }

  it('changes it, and says to log in with it', async () => {
    const { api, user } = await open(LINK, { [RESET]: { status: 204 } });
    await setPassword(user);

    expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent("You've been logged out everywhere.");
    expect(sent(api, '/reset')).toEqual([{ token: 'tok-1', password: PASSWORD }]);
    await user.click(screen.getByRole('link', { name: 'Log in' }));
    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeVisible();
  });

  it('whoever was logged in here is logged out, with their data', async () => {
    const { user, queryClient } = await open(LINK, {
      [REFRESH]: sessionReply(TEST_OWNER),
      [RESET]: { status: 204 },
    });
    expect(await screen.findByText(/You're logged in here as Asha Owner/)).toBeVisible();
    queryClient.setQueryData(['tenants'], 'seen');
    await setPassword(user);
    await screen.findByRole('heading', { name: 'Password changed' });
    expect(getAccessToken()).toBeNull();
    expect(queryClient.getQueryData(['tenants'])).toBeUndefined();
  });

  it('a used or old link says so, with a way to a new one', async () => {
    const { user } = await open(LINK, {
      [RESET]: refusal(400, 'INVALID_RESET_LINK', 'This link is invalid or has expired.'),
    });
    await setPassword(user);
    expect(await screen.findByText('This link is invalid or has expired.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Send me a new link' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });

  it.each([
    ['no answer', { networkError: true } as const],
    ['a 500', refusal(500, 'INTERNAL')],
  ])('after %s: try to log in first, also once the link is used up', async (_, lost) => {
    const { user } = await open(LINK, {
      [RESET]: [lost, refusal(400, 'INVALID_RESET_LINK', 'This link is invalid.')],
    });
    await setPassword(user);
    const unsure = /We couldn't tell whether your new password was saved/;
    expect(await screen.findByText(unsure)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Change password' })).toBeEnabled(),
    );
    expect(screen.getByText(unsure)).toBeVisible();
    expect(screen.queryByText('This link is invalid.')).toBeNull();
  });

  it('a password the API refuses is said under it', async () => {
    const message = 'This password is in a list of leaked ones.';
    const { user } = await open(LINK, {
      [RESET]: {
        status: 400,
        body: { error: { message: 'No', details: [{ path: ['password'], message }] } },
      },
    });
    await setPassword(user);
    await screen.findByText(message);
    expect(fieldOf('New password')).toHaveTextContent(message);
    expect(screen.getByLabelText('New password')).toHaveAccessibleDescription(
      new RegExp(message.replaceAll('.', '\\.')),
    );
  });

  it('without a token asks for the link', async () => {
    await open('/reset-password');
    expect(screen.getByRole('heading', { name: 'Open the link from your email' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Send me a new link' })).toBeVisible();
  });
});

describe('Confirm a new email address', () => {
  const LINK = '/confirm-email#token=tok-1';

  async function confirm(user: UserEvent, password = 'current one') {
    await user.type(screen.getByLabelText('Your current password'), password);
    await user.click(screen.getByRole('button', { name: 'Confirm the address' }));
  }

  it('sends the current password with the token', async () => {
    const { api, user } = await open(LINK, { [CONFIRM]: { status: 204 } });
    await confirm(user);
    expect(
      await screen.findByRole('heading', { name: 'Your new email address is confirmed' }),
    ).toBeVisible();
    expect(sent(api, '/confirm')).toEqual([{ token: 'tok-1', password: 'current one' }]);
    expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute('href', '/login');
  });

  it('somebody logged in stays logged in, and goes to their home', async () => {
    const { user } = await open(LINK, {
      [REFRESH]: sessionReply(TEST_TENANT),
      [CONFIRM]: { status: 204 },
    });
    await confirm(user);
    expect(await screen.findByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/my');
  });

  it('a wrong password is said under it, and the link still works', async () => {
    const message = "That isn't your current password.";
    const { api, user } = await open(LINK, {
      [CONFIRM]: [
        {
          status: 400,
          body: {
            error: { message, code: 'WRONG_PASSWORD', details: [{ path: ['password'], message }] },
          },
        },
        { status: 204 },
      ],
    });
    await confirm(user, 'wrong');
    await screen.findByText(message);
    expect(fieldOf('Your current password')).toHaveTextContent(message);
    await confirm(user);
    await screen.findByRole('heading', { name: 'Your new email address is confirmed' });
    expect(sent(api, '/confirm')).toHaveLength(2);
  });

  it('after no answer: try to log in with the new address first', async () => {
    const { user } = await open(LINK, {
      [CONFIRM]: [{ networkError: true }, refusal(400, 'INVALID_EMAIL_LINK', 'Used up.')],
    });
    await confirm(user);
    const unsure = /We couldn't tell whether your new address was confirmed/;
    expect(await screen.findByText(unsure)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Confirm the address' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Confirm the address' })).toBeEnabled(),
    );
    expect(screen.getByText(unsure)).toBeVisible();
    expect(screen.queryByText('Used up.')).toBeNull();
  });

  it('a link that no longer works says whom to ask', async () => {
    const { user } = await open(LINK, {
      [CONFIRM]: refusal(400, 'INVALID_EMAIL_LINK', 'Ask your landlord to change it again.'),
    });
    await confirm(user);
    expect(await screen.findByText('Ask your landlord to change it again.')).toBeVisible();
  });
});

// With the real address bar (jsdom's window.location), not an in-memory router.
describe("the token in the browser's address", () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it.each(['/accept-invite', '/reset-password', '/confirm-email'])(
    '%s: gone before the first request, and from the history entry',
    async (path) => {
      window.history.replaceState(null, '', `${path}#token=tok-1`);
      const entries = window.history.length;
      const during: string[] = [];
      mockApi({
        [REFRESH]: () => {
          during.push(window.location.href);
          return NO_SESSION;
        },
      });
      render(
        <StrictMode>
          <QueryClientProvider client={new QueryClient()}>
            <BrowserRouter>
              <AuthProvider>
                <App />
              </AuthProvider>
            </BrowserRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(during).toHaveLength(1));
      expect(during[0]).toBe(`http://localhost:3000${path}`);
      expect(window.history.length).toBe(entries);
      expect(JSON.stringify(window.history.state)).not.toContain('tok-1');
      // And the form is there: the token was read before it was taken out.
      expect(await screen.findByRole('button')).toBeInTheDocument();
    },
  );
});
