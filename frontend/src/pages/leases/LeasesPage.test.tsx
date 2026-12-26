import { screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import App from '@/App';
import { aLease, LEASE_ID } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';

const EMPTY = { body: { items: [], nextCursor: null } };

function open(route: string, reply: Parameters<typeof mockApi>[0][string] = EMPTY) {
  const api = mockApi({ 'GET /api/v1/leases': reply });
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
  return { api, ...view };
}

it('lists leases with their flat, tenants and term, linked to each', async () => {
  open('/leases', { body: { items: [aLease({ previousLeaseId: 'c0' })], nextCursor: null } });
  const term = await screen.findByRole('link', { name: '1 Jan 2026 – 31 Dec 2026' });
  expect(term).toHaveAttribute('href', `/leases/${LEASE_ID}`);
  const row = term.closest('tr');
  expect(row).toHaveTextContent('101, Sunrise Apartments');
  expect(row).toHaveTextContent('Priya Sharma');
  expect(row).toHaveTextContent('Renewal');
  expect(row).toHaveTextContent('₹15,000');
});

it.each<[string, Record<string, string>, RegExp]>([
  ['/leases', {}, /No leases yet/],
  ['/leases?view=draft', { status: 'DRAFT' }, /No drafts/],
  ['/leases?view=needs-ending', { needsEnding: 'true' }, /past its last day/],
  ['/leases?view=expiring', { expiringWithinDays: '30' }, /next 30 days/],
  ['/leases?view=credit', { creditToRefund: 'true' }, /credit to refund/],
  ['/leases?view=unbilled', { rentUnbilled: 'true' }, /missing last month's rent/],
  ['/leases?view=renewals', { renewalReady: 'true' }, /No renewal can be activated/],
  ['/leases?view=nonsense', {}, /No leases yet/],
])('%s asks for %o', async (route, query, empty) => {
  const { api } = open(route);
  expect(await screen.findByText(empty)).toBeVisible();
  expect(api.requests[0]?.query).toEqual(query);
});

it('choosing a view puts it in the address and marks it', async () => {
  const { user } = open('/leases');
  await screen.findByText('No leases yet.');
  await user.click(screen.getByRole('link', { name: 'On notice' }));
  await waitFor(() =>
    expect(screen.getByTestId('location')).toHaveTextContent('/leases?view=notice'),
  );
  expect(screen.getByRole('link', { name: 'On notice' })).toHaveAttribute('aria-current', 'page');
});

it('the leases with rent not billed say which months, with the page that bills them', async () => {
  const unbilledMonths = ['2026-11', '2026-12'];
  open('/leases?view=unbilled', {
    body: { items: [aLease({ unbilledMonths })], nextCursor: null },
  });
  expect(await screen.findByRole('columnheader', { name: 'Not billed' })).toBeVisible();
  const bill = screen.getByRole('link', { name: 'Generate rent' });
  expect(bill).toHaveAttribute('href', `/leases/${LEASE_ID}/rent`);
  expect(bill.closest('td')).toHaveTextContent('November 2026 and December 2026');
});

it('no other list has that column', async () => {
  open('/leases', { body: { items: [aLease()], nextCursor: null } });
  await screen.findByRole('link', { name: '1 Jan 2026 – 31 Dec 2026' });
  expect(screen.queryByRole('columnheader', { name: 'Not billed' })).toBeNull();
});
