import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '@/components/AuthProvider';
import type { AuthUser } from '@/lib/session';

export const TEST_OWNER: AuthUser = {
  id: '0190b5a0-0000-7000-8000-000000000001',
  email: 'owner@example.com',
  name: 'Asha Owner',
  role: 'OWNER',
};

export const TEST_TENANT: AuthUser = {
  id: '0190b5a0-0000-7000-8000-000000000002',
  email: 'priya@example.com',
  name: 'Priya Sharma',
  role: 'TENANT',
};

interface RenderOptions {
  route?: string | { pathname: string; state: unknown };
  // { user }: start signed in as that user (no refresh call). 'refresh': start the way a
  // real page load does, asking POST /auth/refresh, which the test answers with mockApi.
  auth?: { user: AuthUser } | 'refresh';
}

// Renders a screen the way main.tsx does, with what each test needs fresh:
// - a new QueryClient, so no cached answer leaks from one test into the next, and with
//   retries off, so a refused request shows its error at once instead of after 3 tries;
// - a MemoryRouter at `route`, an in-memory history in place of the address bar;
// - the AuthProvider, signed in as the test Owner unless `auth` says otherwise.
// Returns Testing Library's queries plus `user`, which types and clicks like a person
// (focus, key presses, then the change), and the QueryClient for tests that look inside it.
export function renderWithApp(
  ui: ReactElement,
  { route = '/', auth = { user: TEST_OWNER } }: RenderOptions = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const user = userEvent.setup();
  const screen = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <AuthProvider initialUser={auth === 'refresh' ? undefined : auth.user}>{ui}</AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...screen, user, queryClient };
}
