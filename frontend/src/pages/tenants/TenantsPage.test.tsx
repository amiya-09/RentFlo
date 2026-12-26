import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { TenantListItem } from '@/api/tenants';
import { aTenant, FLAT_ID, TENANT_ID } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi, type Reply } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';

const LIST = 'GET /api/v1/tenants';

function aRow(overrides: Partial<TenantListItem> = {}): TenantListItem {
  return { ...aTenant(), liveLeases: [], ...overrides };
}

function open(items: TenantListItem[], route = '/tenants', reply?: Reply[]) {
  const api = mockApi({ [LIST]: reply ?? { body: { items, nextCursor: null } } });
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
  return { api, ...view };
}

describe('Tenants list', () => {
  it('shows who they are, where they live and where their login stands', async () => {
    const lease = {
      id: 'c1',
      status: 'NOTICE' as const,
      flat: { id: FLAT_ID, number: '101' },
      building: { id: 'b1', name: 'Sunrise' },
    };
    open([
      aRow({ liveLeases: [lease] }),
      aRow({ id: 'd2', name: 'Ravi Kumar', phone: null, accountStatus: 'ACTIVE' }),
    ]);

    const priya = await screen.findByRole('link', { name: 'Priya Sharma' });
    expect(priya).toHaveAttribute('href', `/tenants/${TENANT_ID}`);
    const row = priya.closest('tr');
    expect(row).toHaveTextContent('priya@example.com');
    expect(row).toHaveTextContent('+91 98765 43210');
    expect(row).toHaveTextContent('Invited');
    expect(row).toHaveTextContent('On notice');
    expect(screen.getByRole('link', { name: '101, Sunrise' })).toHaveAttribute(
      'href',
      `/flats/${FLAT_ID}`,
    );
    expect(screen.getByText('Ravi Kumar').closest('tr')).toHaveTextContent('Can log in');
  });

  it('searches when asked, keeps the search in the address, and combines it with archived', async () => {
    const { api, user } = open([]);
    await screen.findByText(/No tenants to show/);

    await user.type(screen.getByRole('searchbox'), ' priya {Enter}');
    expect(await screen.findByText(/Nobody matches "priya" among current tenants/)).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent('/tenants?search=priya');

    await user.click(screen.getByLabelText('Show archived'));
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        '/tenants?search=priya&archived=true',
      ),
    );
    await waitFor(() => expect(api.requests).toHaveLength(3));
    expect(api.requests.map((r) => [r.query['search'], r.query['archived']])).toEqual([
      [undefined, undefined],
      ['priya', undefined],
      ['priya', 'true'],
    ]);
  });

  it('opens on the search in the address', async () => {
    const { api } = open(
      [aRow({ archivedAt: '2026-12-24T10:00:00.000Z' })],
      '/tenants?search=a%2Bb%40x.in&archived=true',
    );
    expect(await screen.findByText('Archived')).toBeVisible();
    expect(screen.getByRole('searchbox')).toHaveValue('a+b@x.in');
    expect(api.requests[0]?.query).toMatchObject({ search: 'a+b@x.in', archived: 'true' });
  });

  it('a failed load can be tried again', async () => {
    const { user } = open([], '/tenants', [
      { networkError: true },
      { body: { items: [aRow()], nextCursor: null } },
    ]);
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Priya Sharma')).toBeVisible();
  });
});
