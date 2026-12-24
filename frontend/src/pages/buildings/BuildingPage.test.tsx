import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aBuildingDetail, aFloor, BUILDING_ID } from '@/test/fixtures';
import { LocationProbe } from '@/test/LocationProbe';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/buildings/${BUILDING_ID}`;
const ARCHIVED_AT = '2026-12-24T10:00:00.000Z';

const GROUND = aFloor({ number: 0, label: 'Ground' });
const FIRST = aFloor({ number: 1 });
const LIVE = aBuildingDetail({}, [GROUND, FIRST]);
const ARCHIVED = aBuildingDetail({ archivedAt: ARCHIVED_AT }, [
  { ...GROUND, archivedAt: ARCHIVED_AT },
  { ...FIRST, archivedAt: ARCHIVED_AT },
]);

function detail(body: unknown): Reply {
  return { body };
}

async function openBuilding(routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi(routes);
  const view = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route: `/buildings/${BUILDING_ID}` },
  );
  await screen.findByRole('heading', { name: 'Sunrise Apartments' });
  return { api, ...view };
}

const dialog = () => screen.getByRole('alertdialog');

describe('Building page', () => {
  it('shows the building, its address and floors, asking for archived floors too', async () => {
    const { api } = await openBuilding({ [`GET ${PATH}`]: detail(LIVE) });

    expect(screen.getByText('12 MG Road, Pune, Maharashtra 411001')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute(
      'href',
      `/buildings/${BUILDING_ID}/edit`,
    );
    expect(screen.getByRole('button', { name: 'Archive' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Unarchive' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Floor 0 (Ground)' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit Floor 1' })).toBeVisible();
    expect(api.requests[0]?.query).toEqual({ archived: 'true' });
  });

  it('an unknown building says so rather than offering Try again', async () => {
    mockApi({ [`GET ${PATH}`]: refusal(404, 'NOT_FOUND', 'Building not found') });
    renderWithApp(<App />, { route: `/buildings/${BUILDING_ID}` });

    expect(await screen.findByRole('heading', { name: 'Building not found' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});

describe('Building page: archive and unarchive', () => {
  it('archives after asking, then says what went with it and offers Unarchive', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [detail(LIVE), detail(ARCHIVED)],
      [`POST ${PATH}/archive`]: {
        body: { building: ARCHIVED.building, cascade: { floors: 2, flats: 1 } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    expect(dialog()).toHaveAccessibleName('Archive Sunrise Apartments?');
    await user.click(within(dialog()).getByRole('button', { name: 'Archive building' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Archived Sunrise Apartments, with 2 floors and 1 flat.');
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    // The page was read again: archived, read-only.
    const title = screen.getByRole('heading', { name: 'Sunrise Apartments' }).closest('div');
    expect(within(title as HTMLElement).getByText('Archived')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unarchive' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add floor' })).not.toBeInTheDocument();
    expect(screen.getByText(/Unarchive it to change its floors/)).toBeVisible();
    // Its floors are still listed (archived with it), without actions.
    expect(screen.getByText('Ground')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Floor 0/ })).not.toBeInTheDocument();
  });

  it('ARCHIVE_BLOCKED: stays open with the server naming the leases', async () => {
    const message =
      "Can't archive this building while flats in it have active, notice or draft leases: 101 (floor 1, ACTIVE). End or cancel those leases first.";
    const { user } = await openBuilding({
      [`GET ${PATH}`]: detail(LIVE),
      [`POST ${PATH}/archive`]: refusal(409, 'ARCHIVE_BLOCKED', message),
    });

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Archive building' }));

    expect(await within(dialog()).findByText(message)).toBeVisible();
    expect(within(dialog()).getByRole('button', { name: 'Archive building' })).toBeEnabled();
  });

  it('unarchives after asking, with the counts it brought back', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: [detail(ARCHIVED), detail(LIVE)],
      [`POST ${PATH}/unarchive`]: {
        body: { building: LIVE.building, cascade: { floors: 2, flats: 0 } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Unarchive' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Unarchive building' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Unarchived Sunrise Apartments, with 2 floors and 0 flats.');
    expect(screen.getByRole('button', { name: 'Archive' })).toBeVisible();
  });
});

describe('Building page: delete', () => {
  it('deletes after asking, then lands on the list saying so', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: detail(LIVE),
      [`DELETE ${PATH}`]: { status: 204 },
      'GET /api/v1/buildings': { body: { items: [], nextCursor: null } },
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(dialog()).toHaveAccessibleName('Delete Sunrise Apartments?');
    await user.click(within(dialog()).getByRole('button', { name: 'Delete building' }));

    expect(await screen.findByRole('heading', { name: 'Buildings' })).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/buildings$/);
    expectNotice('Deleted Sunrise Apartments.');
    // The deleted building was not asked for again on its way out.
    expect(api.requests.filter((r) => r.method === 'GET' && r.path === PATH)).toHaveLength(1);
  });

  it('DELETE_BLOCKED: says why and offers Archive instead, which archives it', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [detail(LIVE), detail(LIVE), detail(ARCHIVED)],
      [`DELETE ${PATH}`]: refusal(
        409,
        'DELETE_BLOCKED',
        "Can't delete this building: it has history (leases). Archive it instead.",
      ),
      [`POST ${PATH}/archive`]: {
        body: { building: ARCHIVED.building, cascade: { floors: 2, flats: 3 } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Delete building' }));
    expect(
      await within(dialog()).findByText(
        "Can't delete this building: it has history (leases). Archive it instead.",
      ),
    ).toBeVisible();

    await user.click(within(dialog()).getByRole('button', { name: 'Archive instead' }));
    await waitFor(() => expect(dialog()).toHaveAccessibleName('Archive Sunrise Apartments?'));
    await user.click(within(dialog()).getByRole('button', { name: 'Archive building' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Archived Sunrise Apartments, with 2 floors and 3 flats.');
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toContain(`POST ${PATH}/archive`);
  });

  it('an archived building with history is not offered Archive instead', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: detail(ARCHIVED),
      [`DELETE ${PATH}`]: refusal(
        409,
        'DELETE_BLOCKED',
        "Can't delete this building: it has history (leases). Archive it instead.",
      ),
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Delete building' }));

    expect(await within(dialog()).findByText(/it has history/)).toBeVisible();
    expect(
      within(dialog()).queryByRole('button', { name: 'Archive instead' }),
    ).not.toBeInTheDocument();
  });
});
