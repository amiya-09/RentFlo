import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { FlatListItem } from '@/api/property';
import { aBuilding, aBuildingDetail, aFlat, aFloor, aLease, BUILDING_ID } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';

const FLOOR = aFloor({ number: 1 });
const VACANT: FlatListItem = { ...aFlat({ defaultRentPaise: 1_500_000 }), currentLease: null };
const lease = aLease();
const OCCUPIED: FlatListItem = {
  ...aFlat({ id: '0190b5a0-0000-7000-8000-00000000a102', number: '102', occupied: true }),
  currentLease: {
    id: lease.id,
    status: 'NOTICE',
    moveOutDate: '2027-01-31',
    tenants: [...lease.tenants, { id: 'd2', name: 'Ravi Kumar', role: 'CO_TENANT' }],
  },
};

function page(items: unknown[], nextCursor: string | null = null) {
  return { body: { items, nextCursor } };
}

function renderList(route: string, flats: unknown[] = [VACANT, OCCUPIED]) {
  const api = mockApi({
    'GET /api/v1/flats': page(flats),
    'GET /api/v1/buildings': page([aBuilding()]),
    [`GET /api/v1/buildings/${BUILDING_ID}`]: { body: aBuildingDetail({}, [FLOOR]) },
  });
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
  const lastQuery = () => api.requests.filter((r) => r.path === '/api/v1/flats').at(-1)?.query;
  return { api, lastQuery, ...view };
}

describe('Flats list', () => {
  it('shows where each flat is, who lives there and until when', async () => {
    const { lastQuery } = renderList('/flats');

    const vacant = (await screen.findByRole('link', { name: '101' })).closest('tr');
    expect(within(vacant as HTMLElement).getByText('Vacant')).toBeVisible();
    expect(within(vacant as HTMLElement).getByText('Sunrise Apartments, Floor 1')).toBeVisible();
    expect(within(vacant as HTMLElement).getByText('₹15,000')).toBeVisible();

    const occupied = screen.getByRole('link', { name: '102' }).closest('tr');
    expect(occupied).toHaveTextContent('Priya Sharma, Ravi Kumar');
    expect(occupied).toHaveTextContent('On notice');
    expect(occupied).toHaveTextContent('Last day 31 Jan 2027');
    expect(lastQuery()).toEqual({});
  });

  it('filters by building, then floor, then occupancy, all kept in the address', async () => {
    const { user, lastQuery } = renderList('/flats');
    await screen.findByRole('link', { name: '101' });
    expect(screen.getByLabelText('Floor')).toBeDisabled();

    await user.selectOptions(await screen.findByLabelText('Building'), 'Sunrise Apartments');
    await screen.findByRole('option', { name: 'Floor 1' });
    await user.selectOptions(screen.getByLabelText('Floor'), 'Floor 1');
    await user.selectOptions(screen.getByLabelText('Occupancy'), 'Vacant');

    const all = { buildingId: BUILDING_ID, floorId: FLOOR.id, occupancy: 'vacant' };
    await waitFor(() => expect(lastQuery()).toEqual(all));
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/flats?${new URLSearchParams(all).toString()}`,
    );
    // The new flat starts from here.
    expect(screen.getByRole('link', { name: 'Add flat' })).toHaveAttribute(
      'href',
      `/flats/new?buildingId=${BUILDING_ID}&floorId=${FLOOR.id}`,
    );

    // Another building (here: any) lets go of the floor, and keeps the occupancy.
    await user.selectOptions(screen.getByLabelText('Building'), 'Any building');
    await waitFor(() => expect(lastQuery()).toEqual({ occupancy: 'vacant' }));
  });

  it('starts from the filters in the address, ignoring an occupancy that is not one', async () => {
    const { lastQuery } = renderList(`/flats?floorId=${FLOOR.id}&occupancy=haunted&archived=true`);

    await screen.findByRole('link', { name: '101' });
    expect(lastQuery()).toEqual({ floorId: FLOOR.id, archived: 'true' });
    expect(screen.getByRole('checkbox', { name: 'Show archived' })).toBeChecked();
  });

  it('nothing found: says it is the filters, not that there are no flats', async () => {
    renderList('/flats?occupancy=vacant', []);
    expect(await screen.findByText('No flats match these filters.')).toBeVisible();
  });
});
