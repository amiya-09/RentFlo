import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aBuilding } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';

const SUNRISE = aBuilding();
const LAKEVIEW = aBuilding({
  id: '0190b5a0-0000-7000-8000-00000000b002',
  name: 'Lakeview Towers',
  addressLine1: '4 Lake Road',
  addressLine2: 'Near the park',
  city: 'Bengaluru',
  state: 'Karnataka',
  pincode: '560001',
});
const OLD_MILL = aBuilding({
  id: '0190b5a0-0000-7000-8000-00000000b003',
  name: 'Old Mill',
  archivedAt: '2026-12-20T10:00:00.000Z',
});

function page(items: unknown[], nextCursor: string | null = null) {
  return { body: { items, nextCursor } };
}

function renderList(route = '/buildings') {
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
}

describe('Buildings list', () => {
  it('lists the live buildings with their addresses, linked to each page', async () => {
    const api = mockApi({ 'GET /api/v1/buildings': page([SUNRISE, LAKEVIEW]) });
    renderList();

    const link = await screen.findByRole('link', { name: 'Sunrise Apartments' });
    expect(link).toHaveAttribute('href', `/buildings/${SUNRISE.id}`);
    expect(screen.getByText('12 MG Road, Pune, Maharashtra 411001')).toBeVisible();
    expect(
      screen.getByText('4 Lake Road, Near the park, Bengaluru, Karnataka 560001'),
    ).toBeVisible();
    // Live ones only: no ?archived sent.
    expect(api.requests[0]?.query).toEqual({});
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Buildings' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('Show archived asks with ?archived=true, keeps it in the address, and marks them', async () => {
    const api = mockApi({
      'GET /api/v1/buildings': (request) =>
        request.query.archived === 'true' ? page([SUNRISE, OLD_MILL]) : page([SUNRISE]),
    });
    const { user } = renderList();
    await screen.findByRole('link', { name: 'Sunrise Apartments' });
    expect(screen.queryByText('Old Mill')).not.toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Show archived' }));

    const row = (await screen.findByRole('link', { name: 'Old Mill' })).closest('tr');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText('Archived')).toBeVisible();
    expect(api.requests.at(-1)?.query).toEqual({ archived: 'true' });
    expect(screen.getByTestId('location')).toHaveTextContent('/buildings?archived=true');
  });

  it('opened with ?archived=true, starts with the box ticked', async () => {
    const api = mockApi({ 'GET /api/v1/buildings': page([SUNRISE, OLD_MILL]) });
    renderList('/buildings?archived=true');

    expect(await screen.findByRole('link', { name: 'Old Mill' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Show archived' })).toBeChecked();
    expect(api.requests[0]?.query).toEqual({ archived: 'true' });
  });

  it('loads the next page with the cursor', async () => {
    const api = mockApi({
      'GET /api/v1/buildings': [page([SUNRISE], SUNRISE.id), page([LAKEVIEW])],
    });
    const { user } = renderList();
    await screen.findByRole('link', { name: 'Sunrise Apartments' });

    await user.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await screen.findByRole('link', { name: 'Lakeview Towers' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sunrise Apartments' })).toBeVisible();
    expect(api.requests[1]?.query).toEqual({ cursor: SUNRISE.id });
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('with none, says so and points at Add building', async () => {
    mockApi({ 'GET /api/v1/buildings': page([]) });
    renderList();

    expect(await screen.findByText(/No buildings to show/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Add building' })).toHaveAttribute(
      'href',
      '/buildings/new',
    );
  });
});
