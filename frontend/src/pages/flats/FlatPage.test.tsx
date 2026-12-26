import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { FlatDetail } from '@/api/property';
import { aFlatDetail, aLease, FLAT_ID } from '@/test/fixtures';
import { mockApi } from '@/test/mockApi';
import { expectNotice } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/flats/${FLAT_ID}`;
const ARCHIVED_AT = '2026-12-24T10:00:00.000Z';
const LIVE = aFlatDetail();
const ARCHIVED = aFlatDetail({ archivedAt: ARCHIVED_AT });

async function openFlat(routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi(routes);
  const view = renderWithApp(<App />, { route: `/flats/${FLAT_ID}` });
  await screen.findByRole('heading', { name: 'Flat 101' });
  return { api, ...view };
}

const dialog = () => screen.getByRole('alertdialog');
const dialogGone = () =>
  waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

describe('Flat page', () => {
  it('shows the flat, its lease status and everyone who has rented it', async () => {
    const past = aLease({
      id: 'c0',
      status: 'ENDED',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      moveOutDate: '2025-11-30',
      tenants: [{ id: 'd9', name: 'Old Tenant', role: 'PRIMARY' }],
    });
    await openFlat({
      [`GET ${PATH}`]: {
        body: aFlatDetail({ bedrooms: 0, areaSqft: 1200, defaultDepositPaise: 0 }, [
          aLease(),
          past,
        ]),
      },
    });

    expect(screen.getByText('Studio')).toBeVisible();
    expect(screen.getByText('1,200 sq ft')).toBeVisible();
    expect(screen.getByText('No deposit')).toBeVisible();
    const row = screen.getByText('Priya Sharma').closest('tr');
    expect(row).toHaveTextContent('Active');
    expect(row).toHaveTextContent('1 Jan 2026 – 31 Dec 2026');
    expect(row).toHaveTextContent('₹15,000');
    expect(screen.getByText('Old Tenant').closest('tr')).toHaveTextContent('Last day 30 Nov 2025');
    expect(screen.queryByText('Vacant')).not.toBeInTheDocument();
  });

  it('a vacant flat nobody has rented says both', async () => {
    await openFlat({ [`GET ${PATH}`]: { body: LIVE } });
    expect(screen.getByText('Vacant')).toBeVisible();
    expect(screen.getByText('Nobody has rented this flat yet.')).toBeVisible();
  });

  it('an unknown flat says so', async () => {
    mockApi({ [`GET ${PATH}`]: refusal(404, 'NOT_FOUND', 'Flat not found') });
    renderWithApp(<App />, { route: `/flats/${FLAT_ID}` });
    expect(await screen.findByRole('heading', { name: 'Flat not found' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Go to Flats' })).toHaveAttribute('href', '/flats');
  });

  it('archives, then unarchives', async () => {
    const { user } = await openFlat({
      [`GET ${PATH}`]: [{ body: LIVE }, { body: ARCHIVED }, { body: LIVE }],
      [`POST ${PATH}/archive`]: { body: { flat: ARCHIVED.flat } },
      [`POST ${PATH}/unarchive`]: { body: { flat: LIVE.flat } },
    });

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Archive flat' }));
    await dialogGone();
    expectNotice('Archived flat 101.');
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unarchive' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Unarchive flat' }));
    await dialogGone();
    expectNotice('Unarchived flat 101.');
    expect(screen.getByRole('link', { name: 'Edit' })).toBeVisible();
  });

  it.each<[string, Partial<FlatDetail>]>([
    ['floor', { floor: { ...ARCHIVED.floor, archivedAt: ARCHIVED_AT } }],
    [
      'building',
      {
        floor: { ...ARCHIVED.floor, archivedAt: ARCHIVED_AT },
        building: { ...ARCHIVED.building, archivedAt: ARCHIVED_AT },
      },
    ],
  ])('under an archived %s, points there instead of offering Unarchive', async (what, parents) => {
    await openFlat({ [`GET ${PATH}`]: { body: { ...ARCHIVED, ...parents } } });
    expect(screen.getByRole('link', { name: `Unarchive the ${what}` })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Unarchive' })).not.toBeInTheDocument();
  });

  it('DELETE_BLOCKED offers Archive instead', async () => {
    const { user } = await openFlat({
      [`GET ${PATH}`]: { body: LIVE },
      [`DELETE ${PATH}`]: refusal(409, 'DELETE_BLOCKED', "Can't delete this flat: it has history."),
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Delete flat' }));
    await user.click(await within(dialog()).findByRole('button', { name: 'Archive instead' }));
    await waitFor(() => expect(dialog()).toHaveAccessibleName('Archive flat 101?'));
  });

  it('deleting leads to the list, without asking for the deleted flat again', async () => {
    const { api, user } = await openFlat({
      [`GET ${PATH}`]: { body: LIVE },
      [`DELETE ${PATH}`]: { status: 204 },
      'GET /api/v1/flats': { body: { items: [], nextCursor: null } },
      'GET /api/v1/buildings': { body: { items: [], nextCursor: null } },
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Delete flat' }));

    expect(await screen.findByRole('heading', { name: 'Flats' })).toBeVisible();
    expectNotice('Deleted flat 101.');
    expect(api.requests.filter((r) => r.method === 'GET' && r.path === PATH)).toHaveLength(1);
  });
});
