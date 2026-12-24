import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aBuilding, aBuildingDetail, BUILDING_ID } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const DETAIL_PATH = `/api/v1/buildings/${BUILDING_ID}`;

function renderAt(route: string) {
  return renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route },
  );
}

describe('Add a building', () => {
  it('sends the fields trimmed, the PIN without spaces and no blank second line, then opens it', async () => {
    const api = mockApi({
      'POST /api/v1/buildings': { status: 201, body: { building: aBuilding() } },
      [`GET ${DETAIL_PATH}`]: { body: aBuildingDetail() },
    });
    const { user } = renderAt('/buildings/new');

    await user.type(screen.getByLabelText('Building name'), '  Sunrise Apartments ');
    await user.type(screen.getByLabelText('Address'), '12 MG Road');
    await user.type(screen.getByLabelText('City'), 'Pune');
    await user.type(screen.getByLabelText('State'), 'Maharashtra');
    await user.type(screen.getByLabelText('PIN code'), '411 001');
    await user.click(screen.getByRole('button', { name: 'Add building' }));

    expect(await screen.findByRole('heading', { name: 'Sunrise Apartments' })).toBeVisible();
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({
      name: 'Sunrise Apartments',
      addressLine1: '12 MG Road',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
    });
    expect(screen.getByTestId('location')).toHaveTextContent(`/buildings/${BUILDING_ID}`);
    expectNotice('Added Sunrise Apartments. Now add its floors.');
  });

  it('checks before sending: blanks and a bad PIN, each under its field', async () => {
    const api = mockApi({});
    const { user } = renderAt('/buildings/new');

    await user.type(screen.getByLabelText('PIN code'), '01234');
    await user.click(screen.getByRole('button', { name: 'Add building' }));

    expect(await screen.findByText('Enter the building name.')).toBeVisible();
    expect(fieldOf('Address')).toHaveTextContent('Enter the address.');
    expect(fieldOf('City')).toHaveTextContent('Enter the city.');
    expect(fieldOf('State')).toHaveTextContent('Enter the state.');
    expect(fieldOf('PIN code')).toHaveTextContent('Enter a 6-digit PIN code.');
    // The optional line has nothing to say.
    expect(fieldOf('Address line 2 (optional)')).not.toHaveTextContent(/Enter/);
    expect(api.requests).toHaveLength(0);
  });

  it("puts the server's field details under their inputs, anything else in the banner", async () => {
    mockApi({
      'POST /api/v1/buildings': {
        status: 400,
        body: {
          error: {
            message: 'Validation failed',
            details: [
              { path: ['pincode'], message: 'Enter a 6-digit PIN code' },
              { path: ['archivedAt'], message: 'Unrecognized key' },
            ],
          },
        },
      },
    });
    const { user } = renderAt('/buildings/new');

    await user.type(screen.getByLabelText('Building name'), 'Sunrise Apartments');
    await user.type(screen.getByLabelText('Address'), '12 MG Road');
    await user.type(screen.getByLabelText('City'), 'Pune');
    await user.type(screen.getByLabelText('State'), 'Maharashtra');
    await user.type(screen.getByLabelText('PIN code'), '411001');
    await user.click(screen.getByRole('button', { name: 'Add building' }));

    expect(await screen.findByText('Unrecognized key')).toBeVisible();
    expect(fieldOf('PIN code')).toHaveTextContent('Enter a 6-digit PIN code');
    // Still on the form, with what was typed.
    expect(screen.getByLabelText('Building name')).toHaveValue('Sunrise Apartments');
  });
});

describe('Edit a building', () => {
  const LIVE = aBuildingDetail({ addressLine2: 'Near the park' });

  it('sends only what changed, a cleared second line as null, then goes back to it', async () => {
    const api = mockApi({
      [`GET ${DETAIL_PATH}`]: { body: LIVE },
      [`PATCH ${DETAIL_PATH}`]: { body: { building: aBuilding({ city: 'Mumbai' }) } },
    });
    const { user } = renderAt(`/buildings/${BUILDING_ID}/edit`);

    expect(await screen.findByLabelText('Building name')).toHaveValue('Sunrise Apartments');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled(); // nothing changed yet

    await user.clear(screen.getByLabelText('City'));
    await user.type(screen.getByLabelText('City'), 'Mumbai');
    await user.clear(screen.getByLabelText('Address line 2 (optional)'));
    await user.click(save);

    expect(await screen.findByRole('heading', { name: 'Sunrise Apartments' })).toBeVisible();
    expect(api.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      addressLine2: null,
      city: 'Mumbai',
    });
    expectNotice('Saved Sunrise Apartments.');
  });

  it('an archived building is not offered for editing', async () => {
    const api = mockApi({
      [`GET ${DETAIL_PATH}`]: { body: aBuildingDetail({ archivedAt: '2026-12-20T10:00:00Z' }) },
    });
    renderAt(`/buildings/${BUILDING_ID}/edit`);

    expect(await screen.findByText(/This building is archived/)).toBeVisible();
    expect(screen.queryByLabelText('Building name')).not.toBeInTheDocument();
    expect(api.requests).toHaveLength(1);
  });

  it('archived meanwhile in another tab: the refusal shows in the banner', async () => {
    mockApi({
      [`GET ${DETAIL_PATH}`]: { body: LIVE },
      [`PATCH ${DETAIL_PATH}`]: refusal(
        409,
        'ARCHIVED',
        'This building is archived. Unarchive it first.',
      ),
    });
    const { user } = renderAt(`/buildings/${BUILDING_ID}/edit`);

    await user.type(await screen.findByLabelText('Building name'), ' East');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('This building is archived. Unarchive it first.')).toBeVisible();
    expect(screen.getByLabelText('Building name')).toHaveValue('Sunrise Apartments East');
  });

  it('an unknown building says so rather than offering Try again', async () => {
    mockApi({ [`GET ${DETAIL_PATH}`]: refusal(404, 'NOT_FOUND', 'Building not found') });
    renderAt(`/buildings/${BUILDING_ID}/edit`);

    expect(await screen.findByRole('heading', { name: 'Building not found' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Go to Buildings' })).toBeVisible();
  });
});
