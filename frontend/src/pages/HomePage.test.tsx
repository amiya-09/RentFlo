import { screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { Dashboard, DashboardCounts } from '@/api/dashboard';
import App from '@/App';
import { aDashboard } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi, type Reply, type ReplyFn } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const EMPTY = { body: { items: [], nextCursor: null } };

function open(dashboard: Dashboard | Reply[] | ReplyFn, route = '/') {
  const reply =
    typeof dashboard === 'function' || Array.isArray(dashboard) ? dashboard : { body: dashboard };
  const api = mockApi({
    'GET /api/v1/dashboard': reply,
    'GET /api/v1/leases': EMPTY,
    'GET /api/v1/invoices': EMPTY,
    'GET /api/v1/payments': EMPTY,
    'GET /api/v1/deposits': EMPTY,
    'GET /api/v1/razorpay-refunds': EMPTY,
    'GET /api/v1/buildings': EMPTY,
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
  });
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
  return { api, ...view };
}

const waitingList = async () =>
  (await screen.findByRole('heading', { name: 'Needs attention' })).parentElement!;

// Each count, its card, and what the list it opens asks the API for: the same path and filter as
// LISTS in the backend's dashboard.routes.test.ts, where each count is checked against that list.
it.each<[keyof DashboardCounts, string, string, Record<string, string>]>([
  ['leasesNeedingEnding', '2 leases to end', 'leases', { needsEnding: 'true' }],
  [
    'leasesExpiring',
    '2 leases with their last day in 30 days',
    'leases',
    { expiringWithinDays: '30' },
  ],
  ['renewalsReady', '2 renewals to activate', 'leases', { renewalReady: 'true' }],
  ['rentUnbilled', '2 leases with rent not billed', 'leases', { rentUnbilled: 'true' }],
  [
    'leasesWithCreditToRefund',
    '2 ended leases with credit to refund',
    'leases',
    { creditToRefund: 'true' },
  ],
  ['overdueInvoices', '2 overdue invoices', 'invoices', { overdue: 'true' }],
  ['captureProblems', '2 online payments that need you', 'payments', { captureProblem: 'true' }],
  ['depositsInSettlement', '2 deposits to settle', 'deposits', { status: 'IN_SETTLEMENT' }],
  [
    'unfinishedRefunds',
    '2 refunds waiting for Razorpay',
    'razorpay-refunds',
    { unfinished: 'true' },
  ],
])('%s: "%s" opens its list, filtered by nothing else', async (key, name, path, query) => {
  const { api, user } = open(aDashboard({ [key]: 2 }));
  const card = within(await waitingList()).getByRole('link', { name });
  expect(within(await waitingList()).getAllByRole('link')).toEqual([card]);
  await user.click(card);
  const listRequest = () => api.requests.find((request) => request.path === `/api/v1/${path}`);
  await waitFor(() => expect(listRequest()).toBeDefined());
  expect(listRequest()?.query).toEqual(query);
});

it('asks once, for the days its "last day" list uses', async () => {
  const { api } = open(aDashboard());
  await screen.findByText('Nothing needs you right now.');
  const asked = api.requests.filter((request) => request.path === '/api/v1/dashboard');
  expect(asked.map((request) => request.query)).toEqual([{ expiringWithinDays: '30' }]);
});

it('puts what waits first, and the zeros below, still linked', async () => {
  open(aDashboard({ overdueInvoices: 12, leasesNeedingEnding: 1 }));
  const cards = within(await waitingList()).getAllByRole('link');
  expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual([
    '12 overdue invoices',
    '1 lease to end',
  ]);
  const clear = screen.getByRole('heading', { name: 'Nothing waiting' }).parentElement!;
  expect(within(clear).getAllByRole('link')).toHaveLength(7);
  expect(within(clear).getByRole('link', { name: '0 deposits to settle' })).toHaveAttribute(
    'href',
    '/deposits?view=settling',
  );
});

it('says which months were not billed', async () => {
  open(
    aDashboard({ rentUnbilled: 4 }, [
      { month: '2026-12', leases: 1 },
      { month: '2027-01', leases: 4 },
    ]),
  );
  const card = await screen.findByRole('link', { name: '4 leases with rent not billed' });
  expect(card).toHaveAccessibleDescription(
    /December 2026: 1 lease\. January 2027: 4 leases\. The monthly billing normally does this/,
  );
});

it('a failed count is an error with a retry, never a 0', async () => {
  const { user } = open([
    refusal(500, 'INTERNAL_ERROR', 'Something went wrong on our side.'),
    { body: aDashboard({ overdueInvoices: 3 }) },
  ]);
  expect(await screen.findByText("Couldn't load what needs your attention")).toBeVisible();
  const page = screen.getByRole('main');
  expect(page).not.toHaveTextContent('0');
  expect(page).not.toHaveTextContent('Nothing needs you');

  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('link', { name: '3 overdue invoices' })).toBeVisible();
  expect(screen.queryByText("Couldn't load what needs your attention")).toBeNull();
});

it('no answer at all is the same', async () => {
  open([{ networkError: true }]);
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.getByRole('main')).not.toHaveTextContent('0');
});

it('when reading again fails, the counts from before are not left on screen', async () => {
  const { queryClient } = open([
    { body: aDashboard({ overdueInvoices: 3 }) },
    { networkError: true },
  ]);
  await screen.findByRole('link', { name: '3 overdue invoices' });
  await queryClient.refetchQueries({ queryKey: ['dashboard'] }); // as coming back to the tab does
  expect(await screen.findByText("Couldn't load what needs your attention")).toBeVisible();
  expect(screen.queryByRole('link', { name: /overdue invoices/ })).toBeNull();
});

it('coming back reads the counts again, without showing the old ones meanwhile', async () => {
  let answer: (reply: Reply) => void = () => {};
  let calls = 0;
  const { user } = open(() => {
    calls += 1;
    return calls === 1
      ? { body: aDashboard({ overdueInvoices: 3 }) }
      : new Promise<Reply>((resolve) => (answer = resolve));
  });
  await user.click(await screen.findByRole('link', { name: '3 overdue invoices' }));
  await screen.findByRole('heading', { name: 'Invoices' });
  await user.click(screen.getByRole('link', { name: 'Home' }));
  expect(await screen.findByText('Checking what needs your attention…')).toBeVisible();
  expect(screen.queryByRole('link', { name: /overdue invoices/ })).toBeNull();
  answer({ body: aDashboard({ overdueInvoices: 2 }) });
  expect(await screen.findByRole('link', { name: '2 overdue invoices' })).toBeVisible();
});
