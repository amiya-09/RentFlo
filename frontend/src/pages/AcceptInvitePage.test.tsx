import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { StrictMode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import App from '@/App';
import { AuthProvider } from '@/components/AuthProvider';
import { forgetSession, getAccessToken } from '@/lib/session';
import { mockApi, type Reply } from '@/test/mockApi';
import { fieldOf } from '@/test/queries';
import { TEST_OWNER, TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';

const REFRESH = 'POST /api/v1/auth/refresh';
const ACCEPT = 'POST /api/v1/auth/invite/accept';
const LOGOUT = 'POST /api/v1/auth/logout';
const NO_SESSION = refusal(401, 'SESSION_EXPIRED');
const INVALID = refusal(
  400,
  'INVALID_INVITE',
  'This invite link is invalid or has expired. Ask the owner to send a new one.',
);
const PASSWORD = 'four unrelated words';
const LINK = '/accept-invite#token=tok-1';
const MAYBE = /We couldn't tell whether your password was saved/;

async function open(routes: Parameters<typeof mockApi>[0], route = LINK) {
  const api = mockApi({ [REFRESH]: NO_SESSION, [LOGOUT]: { status: 204 }, ...routes });
  const view = renderWithApp(<App />, { route, auth: 'refresh' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Set password' })).toBeEnabled());
  return { api, ...view };
}

async function setPassword(user: UserEvent, password = PASSWORD, repeat = password) {
  await user.type(screen.getByLabelText('New password'), password);
  await user.type(screen.getByLabelText('The same password again'), repeat);
  await user.click(screen.getByRole('button', { name: 'Set password' }));
}

const accepts = (api: ReturnType<typeof mockApi>) =>
  api.requests.filter((r) => r.path.endsWith('/invite/accept')).map((r) => r.body);

beforeEach(() => forgetSession());

describe('Accept an invite', () => {
  it('sets the password, then ends the session that came with it', async () => {
    const { api, user } = await open({ [ACCEPT]: sessionReply(TEST_TENANT) });
    await setPassword(user);

    expect(await screen.findByRole('heading', { name: 'Your password is set' })).toBeVisible();
    expect(screen.getByText('priya@example.com')).toBeVisible();
    expect(api.requests.map((r) => r.path)).toEqual([
      '/api/v1/auth/refresh',
      '/api/v1/auth/invite/accept',
      '/api/v1/auth/logout',
    ]);
    // The repeat is only this page's check: it isn't sent.
    expect(accepts(api)).toEqual([{ token: 'tok-1', password: PASSWORD }]);
    expect(getAccessToken()).toBeNull();
  });

  it('still says it worked when that session could not be ended', async () => {
    const { user } = await open({
      [ACCEPT]: sessionReply(TEST_TENANT),
      [LOGOUT]: { networkError: true },
    });
    await setPassword(user);
    expect(await screen.findByRole('heading', { name: 'Your password is set' })).toBeVisible();
    expect(getAccessToken()).toBeNull();
  });

  it("warns a logged-in Owner, whose session and cached data don't survive it", async () => {
    const { user, queryClient } = await open({
      [REFRESH]: sessionReply(TEST_OWNER),
      [ACCEPT]: sessionReply(TEST_TENANT),
    });
    expect(screen.getByText(/You're logged in here as Asha Owner/)).toBeVisible();
    queryClient.setQueryData(['tenants'], 'the Owner’s data');

    await setPassword(user);
    await screen.findByRole('heading', { name: 'Your password is set' });
    expect(queryClient.getQueryData(['tenants'])).toBeUndefined();
    expect(getAccessToken()).toBeNull();
  });

  it("drops the Owner's token even when the new session could not be ended", async () => {
    const { user } = await open({
      [REFRESH]: sessionReply(TEST_OWNER),
      [ACCEPT]: sessionReply(TEST_TENANT),
      [LOGOUT]: { networkError: true },
    });
    expect(getAccessToken()).not.toBeNull();
    await setPassword(user);
    await screen.findByRole('heading', { name: 'Your password is set' });
    expect(getAccessToken()).toBeNull();
  });

  it('waits for the session check, which uses the cookie this request replaces', async () => {
    let answer: (reply: Reply) => void = () => {};
    mockApi({ [REFRESH]: () => new Promise<Reply>((resolve) => (answer = resolve)) });
    renderWithApp(<App />, { route: LINK, auth: 'refresh' });
    const button = await screen.findByRole('button', { name: 'Set password' });
    expect(button).toBeDisabled();
    answer(NO_SESSION);
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('checks the length and the repeat before sending', async () => {
    const { api, user } = await open({});
    await setPassword(user, 'too short', 'too shorx');
    expect(await screen.findByText('Use at least 12 characters.')).toBeVisible();

    await user.clear(screen.getByLabelText('New password'));
    await user.clear(screen.getByLabelText('The same password again'));
    await setPassword(user, PASSWORD, `${PASSWORD} `); // a space counts
    expect(await screen.findByText("The two passwords don't match.")).toBeVisible();
    expect(accepts(api)).toEqual([]);
  });

  it('a link that no longer works says so, with no hint that the password was saved', async () => {
    const { api, user } = await open({ [ACCEPT]: INVALID });
    await setPassword(user);
    expect(await screen.findByText(/This invite link is invalid or has expired/)).toBeVisible();
    expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
    // Refused, not expired: nothing refreshes.
    expect(api.requests.map((r) => r.path)).toEqual([
      '/api/v1/auth/refresh',
      '/api/v1/auth/invite/accept',
    ]);
  });

  it.each([
    ['no answer', { networkError: true } as const],
    ['a 500', refusal(500, 'INTERNAL')],
  ])('after %s, says to try logging in; a used-up link then says the same', async (_, lost) => {
    const { user } = await open({ [ACCEPT]: [lost, INVALID] });
    await setPassword(user);
    expect(await screen.findByText(MAYBE)).toBeVisible();
    expect(screen.getByRole('link', { name: 'log in with it' })).toHaveAttribute('href', '/login');

    await user.click(screen.getByRole('button', { name: 'Set password' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set password' })).toBeEnabled());
    expect(screen.getByText(MAYBE)).toBeVisible();
    expect(screen.queryByText(/Ask the owner to send a new one/)).not.toBeInTheDocument();
  });

  it('a login turned off, and too many tries, are said too', async () => {
    const { user } = await open({
      [ACCEPT]: [
        refusal(403, 'LOGIN_DISABLED', 'Your login is disabled. Contact the owner.'),
        { ...refusal(429, 'RATE_LIMITED', 'Too many tries'), headers: { 'Retry-After': '30' } },
      ],
    });
    await setPassword(user);
    expect(await screen.findByText('Your login is disabled. Contact the owner.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('button', { name: /^Try again in \d+ s$/ })).toBeDisabled();
  });

  it("puts the server's own rule under the password", async () => {
    const { user } = await open({
      [ACCEPT]: {
        status: 400,
        body: {
          error: {
            message: 'Invalid request',
            details: [{ path: ['password'], message: 'Too easy to guess' }],
          },
        },
      },
    });
    await setPassword(user);
    await screen.findByText('Too easy to guess');
    expect(fieldOf('New password')).toHaveTextContent('Too easy to guess');
  });

  it.each(['/accept-invite', '/accept-invite#token=', '/accept-invite#other=1'])(
    'without a token (%s) asks for the link',
    async (route) => {
      mockApi({ [REFRESH]: NO_SESSION });
      renderWithApp(<App />, { route, auth: 'refresh' });
      expect(
        await screen.findByRole('heading', { name: 'Open the link from your email' }),
      ).toBeVisible();
    },
  );
});

// With the real address bar (jsdom's window.location), not an in-memory router.
describe("the token in the browser's address", () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  function openInBrowser() {
    window.history.replaceState(null, '', LINK);
    const entries = window.history.length;
    const api = mockApi({ [REFRESH]: NO_SESSION, [ACCEPT]: INVALID });
    render(
      // StrictMode, as main.tsx: it runs each effect twice, so reading must survive the removal.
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
    return { api, entries, user: userEvent.setup() };
  }

  it('is read once, then gone from the address, with no history entry added', async () => {
    const { api, entries, user } = openInBrowser();
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(window.location.pathname).toBe('/accept-invite');
    expect(window.history.length).toBe(entries);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Set password' })).toBeEnabled());
    await setPassword(user);
    await screen.findByText(/This invite link is invalid/);
    expect(accepts(api)).toEqual([{ token: 'tok-1', password: PASSWORD }]);
  });

  it('a newer link opened in the same tab replaces it', async () => {
    const { api, user } = openInBrowser();
    await waitFor(() => expect(window.location.hash).toBe(''));

    act(() => {
      window.history.replaceState(null, '', '/accept-invite#token=tok-2');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(window.location.hash).toBe(''));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set password' })).toBeEnabled());
    await setPassword(user);
    await screen.findByText(/This invite link is invalid/);
    expect(accepts(api)).toEqual([{ token: 'tok-2', password: PASSWORD }]);
  });
});
