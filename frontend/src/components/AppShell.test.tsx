import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import App from '@/App';
import { forgetSession } from '@/lib/session';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';
import { TEST_OWNER } from '@/test/renderWithApp';

function renderShell(route = '/') {
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
}

// What was asked of /auth. The home page behind the shell reads its counts too.
const authRequests = (api: ReturnType<typeof mockApi>) =>
  api.requests.filter((request) => request.path.startsWith('/api/v1/auth/'));

beforeEach(() => {
  forgetSession();
});

describe('AppShell', () => {
  it('shows who is logged in and the screens that exist', () => {
    renderShell();

    expect(screen.getByText('Asha Owner')).toBeVisible();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual([
      'Home',
      'Buildings',
      'Flats',
      'Tenants',
      'Leases',
      'Invoices',
      'Payments',
      'Deposits',
      'Refunds',
      'Settings',
      'System status',
    ]);
    expect(within(nav).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
  });

  it('an unknown address inside the app says so', () => {
    renderShell('/nowhere');

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  });

  it('Log out ends the session on the server, empties the cache and shows the login page', async () => {
    const api = mockApi({ 'POST /api/v1/auth/logout': { status: 204 } });
    const { user, queryClient } = renderShell();
    queryClient.setQueryData(['tenants'], { items: ['someone'] });

    await user.click(screen.getByRole('button', { name: 'Log out' }));

    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeVisible();
    expect(authRequests(api).map((r) => r.path)).toEqual(['/api/v1/auth/logout']);
    expect(queryClient.getQueryData(['tenants'])).toBeUndefined();
    // Logged out on purpose: no "your session has ended".
    expect(screen.queryByText('Your session has ended. Please log in again.')).toBeNull();
  });

  it('a failed logout says so and stays logged in', async () => {
    mockApi({ 'POST /api/v1/auth/logout': refusal(500, 'INTERNAL') });
    const { user } = renderShell();

    await user.click(screen.getByRole('button', { name: 'Log out' }));

    expect(await screen.findByText("Couldn't log out. Try again.")).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Welcome, Asha Owner' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeEnabled();
  });

  it('Log out everywhere asks first; Cancel sends nothing', async () => {
    const api = mockApi({});
    const { user } = renderShell();

    await user.click(screen.getByRole('button', { name: 'Log out everywhere' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Log out on every device?')).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(authRequests(api)).toEqual([]);
  });

  it('Log out everywhere, confirmed: refresh, then logout-all with the fresh token', async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-fresh'),
      'POST /api/v1/auth/logout-all': { status: 204 },
    });
    const { user } = renderShell();

    await user.click(screen.getByRole('button', { name: 'Log out everywhere' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Log out everywhere' }));

    expect(await screen.findByRole('heading', { name: 'Log in to RentFlo' })).toBeVisible();
    expect(authRequests(api).map((r) => [r.path, r.headers['authorization']])).toEqual([
      ['/api/v1/auth/refresh', undefined],
      ['/api/v1/auth/logout-all', 'Bearer token-fresh'],
    ]);
  });
});
