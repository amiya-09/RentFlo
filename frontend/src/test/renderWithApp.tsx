import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';

// Renders a screen the way main.tsx does, with what each test needs fresh:
// - a new QueryClient, so no cached answer leaks from one test into the next, and with
//   retries off, so a refused request shows its error at once instead of after 3 tries;
// - a MemoryRouter at `route`, an in-memory history in place of the address bar.
// Returns Testing Library's queries plus `user`, which types and clicks like a person
// (focus, key presses, then the change), and the QueryClient for tests that look inside it.
// Piece 39b adds a logged-in Owner here.
export function renderWithApp(ui: ReactElement, { route = '/' }: { route?: string } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const user = userEvent.setup();
  const screen = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...screen, user, queryClient };
}
