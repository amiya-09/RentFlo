import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import {
  aBuilding,
  aBuildingDetail,
  aFlat,
  aFlatDetail,
  aFloor,
  BUILDING_ID,
  FLAT_ID,
} from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const FLOOR = aFloor({ number: 1 });
const OLD_FLOOR = aFloor({ number: 2, archivedAt: '2026-12-20T10:00:00.000Z' });
const FLAT_PATH = `/api/v1/flats/${FLAT_ID}`;
const WARNING = {
  code: 'FLAT_NUMBER_IN_BUILDING',
  message: 'Flat 101 also exists on floor 2 of this building.',
};

function renderAt(route: string, routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi({
    'GET /api/v1/buildings': { body: { items: [aBuilding()], nextCursor: null } },
    [`GET /api/v1/buildings/${BUILDING_ID}`]: { body: aBuildingDetail({}, [FLOOR, OLD_FLOOR]) },
    ...routes,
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

const NEW_HERE = `/flats/new?buildingId=${BUILDING_ID}&floorId=${FLOOR.id}`;

describe('Add a flat', () => {
  it('asks for the building and floor first, offering live ones only', async () => {
    const { user } = renderAt('/flats/new', {});

    expect(screen.getByText('Choose the building and floor the flat is on.')).toBeVisible();
    expect(screen.queryByLabelText('Flat number')).not.toBeInTheDocument();

    await screen.findByRole('option', { name: 'Sunrise Apartments' });
    await user.selectOptions(screen.getByLabelText('Building'), 'Sunrise Apartments');
    await screen.findByRole('option', { name: 'Floor 1' });
    expect(screen.queryByRole('option', { name: /Floor 2/ })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Floor'), 'Floor 1');

    expect(screen.getByLabelText('Flat number')).toBeVisible();
  });

  it('sends money as paise and leaves blanks out, then shows the advice on its page', async () => {
    const { api, user } = renderAt(NEW_HERE, {
      [`POST /api/v1/floors/${FLOOR.id}/flats`]: {
        status: 201,
        body: { flat: aFlat(), warnings: [WARNING] },
      },
      [`GET ${FLAT_PATH}`]: { body: aFlatDetail() },
    });

    await user.type(screen.getByLabelText('Flat number'), ' a-101 ');
    await user.type(screen.getByLabelText('Area in sq ft (optional)'), '1,200');
    await user.type(screen.getByLabelText('Usual monthly rent (optional)'), '15,000');
    await user.type(screen.getByLabelText('Usual deposit (optional)'), '0');
    await user.click(screen.getByRole('button', { name: 'Add flat' }));

    expect(await screen.findByRole('heading', { name: 'Flat 101' })).toBeVisible();
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({
      number: 'A-101',
      areaSqft: 1200,
      defaultRentPaise: 1_500_000,
      defaultDepositPaise: 0,
    });
    expectNotice('Added flat 101.');
    expect(screen.getByText(WARNING.message)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(WARNING.message)).not.toBeInTheDocument();
  });

  it('checks before sending, each message under its field', async () => {
    const { api, user } = renderAt(NEW_HERE, {});

    await user.type(screen.getByLabelText('Flat number'), 'A 2');
    await user.type(screen.getByLabelText('Bedrooms (optional)'), '21');
    await user.type(screen.getByLabelText('Usual monthly rent (optional)'), '0');
    await user.click(screen.getByRole('button', { name: 'Add flat' }));

    expect(await screen.findByText(/Use letters and digits/)).toBeVisible();
    expect(fieldOf('Bedrooms (optional)')).toHaveTextContent('Enter a whole number from 0 to 20.');
    expect(fieldOf('Usual monthly rent (optional)')).toHaveTextContent('Enter an amount above ₹0.');
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('FLAT_NUMBER_TAKEN lands under the number, once', async () => {
    const message = 'Flat 101 already exists on this floor (it may be archived).';
    const { user } = renderAt(NEW_HERE, {
      [`POST /api/v1/floors/${FLOOR.id}/flats`]: refusal(409, 'FLAT_NUMBER_TAKEN', message),
    });

    await user.type(screen.getByLabelText('Flat number'), '101');
    await user.click(screen.getByRole('button', { name: 'Add flat' }));

    expect(await screen.findAllByText(message)).toHaveLength(1);
    expect(fieldOf('Flat number')).toHaveTextContent(message);
  });
});

describe('Edit a flat', () => {
  it('sends only what changed, a cleared field as null', async () => {
    const before = aFlatDetail({ bedrooms: 2, defaultRentPaise: 1_500_050, notes: 'Corner' });
    const { api, user } = renderAt(`/flats/${FLAT_ID}/edit`, {
      [`GET ${FLAT_PATH}`]: { body: before },
      [`PATCH ${FLAT_PATH}`]: { body: { flat: before.flat, warnings: [] } },
    });

    const rent = await screen.findByLabelText('Usual monthly rent (optional)');
    expect(rent).toHaveValue('15000.50');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await user.clear(rent);
    await user.type(rent, '16000');
    await user.clear(screen.getByLabelText('Notes (optional)'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByRole('heading', { name: 'Flat 101' })).toBeVisible();
    expect(api.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      defaultRentPaise: 1_600_000,
      notes: null,
    });
    expectNotice('Saved flat 101.');
  });

  it('an archived flat is not offered for editing', async () => {
    renderAt(`/flats/${FLAT_ID}/edit`, {
      [`GET ${FLAT_PATH}`]: { body: aFlatDetail({ archivedAt: '2026-12-20T10:00:00.000Z' }) },
    });
    expect(await screen.findByText(/This flat is archived/)).toBeVisible();
    expect(screen.queryByLabelText('Flat number')).not.toBeInTheDocument();
  });
});
