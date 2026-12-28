import { act, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi, type Reply } from '@/test/mockApi';
import { TEST_OWNER, TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';
import { apiFetch } from './api';
import { reloadPage } from './reloadPage';
import { SessionChangedError, forgetSession, logoutEverywhere, type AuthUser } from './session';
import { useRequestId } from './useRequestId';

// One browser, two people: one after the other, or one in each tab. Nothing the first one saw may
// reach the second, and nothing the first one asked for may be done as the second.

vi.mock('./reloadPage', () => ({ reloadPage: vi.fn() }));

const REFRESH = 'POST /api/v1/auth/refresh';
const LOGIN = 'POST /api/v1/auth/login';
const LOGOUT = 'POST /api/v1/auth/logout';

const ROHAN: AuthUser = {
  id: '0190b5a0-0000-7000-8000-000000000003',
  email: 'rohan@example.com',
  name: 'Rohan Mehta',
  role: 'TENANT',
};

const SECRET = ['my', 'invoices'];

async function openAs(user: AuthUser, routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [REFRESH]: sessionReply(user, `token-${user.name}`), ...routes });
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route: '/', auth: 'refresh' },
  );
  await screen.findByRole('heading', { name: `Welcome, ${user.name}` });
  view.queryClient.setQueryData(SECRET, `seen by ${user.name}`);
  return { api, ...view };
}

async function logInAs(view: Awaited<ReturnType<typeof openAs>>, person: AuthUser) {
  await view.user.type(await screen.findByLabelText('Email'), person.email);
  await view.user.type(screen.getByLabelText('Password'), 'correct horse');
  await view.user.click(screen.getByRole('button', { name: 'Log in' }));
  await screen.findByRole('heading', { name: `Welcome, ${person.name}` });
}

beforeEach(() => forgetSession());

describe('one after the other', () => {
  it.each([
    ['two tenants', TEST_TENANT, ROHAN, '/my'],
    ['the Owner, then a tenant', TEST_OWNER, TEST_TENANT, '/my'],
    ['a tenant, then the Owner', TEST_TENANT, TEST_OWNER, '/'],
  ])('%s: logging out leaves nothing for the next', async (_, first, second, home) => {
    const view = await openAs(first, { [LOGOUT]: { status: 204 }, [LOGIN]: sessionReply(second) });

    await view.user.click(screen.getByRole('button', { name: 'Log out' }));
    await screen.findByRole('heading', { name: 'Log in to RentFlo' });
    expect(view.queryClient.getQueryCache().getAll()).toEqual([]);
    // Not `?from=` either: it's the first person's address.
    expect(screen.getByTestId('location').textContent).toBe('/login');

    await logInAs(view, second);
    expect(view.queryClient.getQueryData(SECRET)).toBeUndefined();
    expect(screen.getByTestId('location').textContent).toBe(home);
    expect(screen.queryByText(first.name)).toBeNull();
  });

  it('a session that ends leaves nothing either', async () => {
    const view = await openAs(TEST_TENANT, {
      [REFRESH]: [sessionReply(TEST_TENANT), refusal(401, 'SESSION_EXPIRED')],
      'GET /api/v1/me/thing': refusal(401, 'TOKEN_EXPIRED'),
      [LOGIN]: sessionReply(ROHAN),
    });
    await act(() => apiFetch('/me/thing').catch(() => undefined));

    await screen.findByText('Your session has ended. Please log in again.');
    expect(view.queryClient.getQueryCache().getAll()).toEqual([]);
    await logInAs(view, ROHAN);
    expect(view.queryClient.getQueryData(SECRET)).toBeUndefined();
  });

  it("an answer that arrives after the logout is thrown away, the next person's too", async () => {
    let answer: (reply: Reply) => void = () => {};
    const view = await openAs(TEST_TENANT, {
      [LOGOUT]: { status: 204 },
      [LOGIN]: sessionReply(ROHAN),
      'GET /api/v1/me/slow': () => new Promise<Reply>((resolve) => (answer = resolve)),
    });
    const late = apiFetch('/me/slow');
    const settled = expect(late).rejects.toBeInstanceOf(SessionChangedError);

    await view.user.click(screen.getByRole('button', { name: 'Log out' }));
    await logInAs(view, ROHAN);
    answer({ body: 'for Priya' });
    await settled;
  });

  it("a request id isn't the next person's", async () => {
    const ids: string[] = [];
    function Form() {
      const [id] = useRequestId('payment:1');
      ids.push(id);
      return null;
    }
    mockApi({ [REFRESH]: [sessionReply(TEST_TENANT), sessionReply(ROHAN)] });
    const { refreshSession } = await import('./session');
    await refreshSession();
    renderWithApp(<Form />).unmount();
    renderWithApp(<Form />).unmount();
    forgetSession();
    await refreshSession();
    renderWithApp(<Form />);
    expect(ids[0]).toBe(ids.at(-2)); // the same person: the same id
    expect(ids.at(-1)).not.toBe(ids[0]);
  });
});

describe('one in each tab', () => {
  // Priya's tab is open; Rohan logs in in another one, which replaces the browser's cookie. The
  // next refresh in Priya's tab answers with Rohan.
  it("starts again as the other person, and doesn't send the first one's request as them", async () => {
    const view = await openAs(TEST_TENANT, {
      [REFRESH]: [sessionReply(TEST_TENANT), sessionReply(ROHAN)],
      'POST /api/v1/me/invoices/i1/pay': refusal(401, 'TOKEN_EXPIRED'),
    });

    await act(async () => {
      await expect(
        apiFetch('/me/invoices/i1/pay', { method: 'POST', body: { amountPaise: 100 } }),
      ).rejects.toBeInstanceOf(SessionChangedError);
    });

    const paid = view.api.requests.filter((r) => r.path.endsWith('/pay'));
    expect(paid).toHaveLength(1); // as Priya, refused; never as Rohan
    expect(view.queryClient.getQueryData(SECRET)).toBeUndefined();
    expect(screen.queryByText('Priya Sharma')).toBeNull();
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('location').textContent).toBe('/my');
  });

  it('two requests that were refused together: neither goes out as the other person', async () => {
    const view = await openAs(TEST_TENANT, {
      [REFRESH]: [sessionReply(TEST_TENANT), sessionReply(ROHAN)],
      'GET /api/v1/me/a': refusal(401, 'TOKEN_EXPIRED'),
      'GET /api/v1/me/b': refusal(401, 'TOKEN_EXPIRED'),
    });
    await act(async () => {
      const results = await Promise.allSettled([apiFetch('/me/a'), apiFetch('/me/b')]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    });
    expect(view.api.requests.filter((r) => /\/me\/[ab]$/.test(r.path))).toHaveLength(2);
  });

  it("Log out everywhere doesn't log the other person out of their devices", async () => {
    const { api } = await openAs(TEST_TENANT, {
      [REFRESH]: [sessionReply(TEST_TENANT), sessionReply(ROHAN)],
    });
    await act(async () => {
      await expect(logoutEverywhere()).rejects.toBeInstanceOf(SessionChangedError);
    });
    expect(api.requests.map((r) => r.path)).not.toContain('/api/v1/auth/logout-all');
  });

  it('the page that comes back says who is logged in now', async () => {
    mockApi({ [REFRESH]: sessionReply(ROHAN) });
    const notice = "You're now logged in as Rohan Mehta, from another tab.";
    renderWithApp(<App />, { route: { pathname: '/my', state: { notice } }, auth: 'refresh' });
    await waitFor(() => expect(screen.getByText(notice)).toBeVisible());
  });
});
