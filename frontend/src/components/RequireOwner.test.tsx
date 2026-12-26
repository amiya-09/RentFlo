import { act, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import App from '@/App';
import { apiFetch } from '@/lib/api';
import { forgetSession } from '@/lib/session';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { TEST_OWNER, TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';

function renderApp(route: string, auth: Parameters<typeof renderWithApp>[1] = { auth: 'refresh' }) {
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route, ...auth },
  );
}

beforeEach(() => {
  forgetSession();
});

describe('RequireOwner and the session on page load', () => {
  it('checks the session first, then shows the Owner screen', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER) });

    renderApp('/');

    expect(screen.getByText('Checking your session…')).toBeInTheDocument();
    expect(screen.queryByLabelText('Email')).toBeNull(); // no login form flashing
    expect(await screen.findByRole('heading', { name: 'Welcome, Asha Owner' })).toBeVisible();
  });

  it('no session: the login page, remembering where we were going', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED') });

    renderApp('/status?x=1');

    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent('/login?from=%2Fstatus%3Fx%3D1');
  });

  it('from Home, plain /login', async () => {
    mockApi({ 'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED') });

    renderApp('/');

    await screen.findByRole('heading', { name: 'Log in to RentFlo' });
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/login$/);
  });

  it('server unreachable: says so, not "log in", and Try again asks again', async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': [{ networkError: true }, sessionReply(TEST_OWNER)],
    });
    const { user } = renderApp('/');

    expect(await screen.findByText("Couldn't reach the server")).toBeVisible();
    expect(screen.queryByLabelText('Email')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('heading', { name: 'Welcome, Asha Owner' })).toBeVisible();
    const refreshes = api.requests.filter(({ path }) => path === '/api/v1/auth/refresh');
    expect(refreshes).toHaveLength(2);
  });

  it("a tenant's session sees that this is the Owner's app, and can log out", async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': sessionReply(TEST_TENANT),
      'POST /api/v1/auth/logout': { status: 204 },
    });
    const { user } = renderApp('/');

    expect(await screen.findByText("This is the Owner's app")).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Log out' }));

    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeVisible();
    expect(api.requests.map((r) => r.path)).toContain('/api/v1/auth/logout');
  });

  it('a session that ends while in use: the login page says so, and the cache is emptied', async () => {
    // Installed before rendering: the status page asks GET /health as soon as it shows.
    mockApi({
      'GET /api/v1/buildings': refusal(401, 'TOKEN_EXPIRED'),
      'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED'),
      'GET /health': { body: { status: 'ok', postgres: 'up', redis: 'up' } },
    });
    const { queryClient } = renderApp('/status', { auth: { user: TEST_OWNER } });
    queryClient.setQueryData(['tenants'], { items: ['someone'] });
    await screen.findByText('Redis');

    await act(() => apiFetch('/buildings').catch(() => undefined));

    expect(await screen.findByText('Your session has ended. Please log in again.')).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent('/login?from=%2Fstatus');
    expect(queryClient.getQueryData(['tenants'])).toBeUndefined();
  });
});
