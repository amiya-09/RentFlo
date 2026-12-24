import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aBuildingDetail, aFloor, BUILDING_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/buildings/${BUILDING_ID}`;
const ARCHIVED_AT = '2026-12-24T10:00:00.000Z';

const GROUND = aFloor({ number: 0, label: 'Ground' });
const FIRST = aFloor({ number: 1 });
const SECOND_ARCHIVED = aFloor({ number: 2, archivedAt: ARCHIVED_AT });
const BASEMENT = aFloor({ number: -1, label: 'Basement' });

function detailReply(...floors: ReturnType<typeof aFloor>[]) {
  return { body: aBuildingDetail({}, floors) };
}

async function openBuilding(routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi(routes);
  const view = renderWithApp(<App />, { route: `/buildings/${BUILDING_ID}` });
  await screen.findByRole('heading', { name: 'Floors' });
  return { api, ...view };
}

const formDialog = () => screen.getByRole('dialog');
const confirmDialog = () => screen.getByRole('alertdialog');

describe('Floors: listing', () => {
  it('hides archived floors until asked, saying how many there are', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: detailReply(GROUND, FIRST, SECOND_ARCHIVED),
    });

    expect(screen.getByRole('button', { name: 'Edit Floor 1' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Unarchive Floor 2' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Show archived floors (1)' }));

    expect(screen.getByRole('button', { name: 'Unarchive Floor 2' })).toBeVisible();
    // An archived floor can't be edited or archived again.
    expect(screen.queryByRole('button', { name: 'Edit Floor 2' })).not.toBeInTheDocument();
  });

  it('with no floors, says where to start', async () => {
    await openBuilding({ [`GET ${PATH}`]: detailReply() });

    expect(screen.getByText('No floors yet. Start with the ground floor, number 0.')).toBeVisible();
    expect(
      screen.queryByRole('checkbox', { name: /Show archived floors/ }),
    ).not.toBeInTheDocument();
  });
});

describe('Floors: add and edit', () => {
  it('adds a floor: number and name sent, the dialog closes, the list is read again', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [detailReply(GROUND, FIRST), detailReply(BASEMENT, GROUND, FIRST)],
      [`POST ${PATH}/floors`]: { status: 201, body: { floor: BASEMENT } },
    });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    // One above the highest, to start with.
    expect(within(formDialog()).getByLabelText('Floor number')).toHaveValue(2);
    await user.clear(within(formDialog()).getByLabelText('Floor number'));
    await user.type(within(formDialog()).getByLabelText('Floor number'), '-1');
    await user.type(within(formDialog()).getByLabelText('Name (optional)'), ' Basement ');
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({
      number: -1,
      label: 'Basement',
    });
    expect(screen.getByRole('button', { name: 'Edit Floor -1 (Basement)' })).toBeVisible();
  });

  it('a blank name is left out; the first floor is suggested as 0', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [detailReply(), detailReply(aFloor({ number: 0 }))],
      [`POST ${PATH}/floors`]: { status: 201, body: { floor: aFloor({ number: 0 }) } },
    });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    expect(within(formDialog()).getByLabelText('Floor number')).toHaveValue(0);
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({ number: 0 });
  });

  it('checks the number before sending', async () => {
    const { api, user } = await openBuilding({ [`GET ${PATH}`]: detailReply(GROUND) });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    const number = within(formDialog()).getByLabelText('Floor number');
    await user.clear(number);
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));
    expect(
      await within(formDialog()).findByText(
        'Enter the floor number: 0 for the ground floor, -1 for a basement.',
      ),
    ).toBeVisible();

    await user.type(number, '201');
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));
    expect(await within(formDialog()).findByText('Use a number from -5 to 200.')).toBeVisible();
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('FLOOR_NUMBER_TAKEN lands under the number, and the dialog stays open', async () => {
    const message =
      'Floor 2 already exists in this building (it may be archived). Unarchive it or use another number.';
    const { user } = await openBuilding({
      [`GET ${PATH}`]: detailReply(GROUND, FIRST),
      [`POST ${PATH}/floors`]: refusal(409, 'FLOOR_NUMBER_TAKEN', message),
    });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));

    await within(formDialog()).findByText(message);
    expect(fieldOf('Floor number')).toHaveTextContent(message);
    // Only there, not in a banner as well.
    expect(within(formDialog()).getAllByText(message)).toHaveLength(1);
  });

  it('edits a floor: only what changed, a cleared name as null', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [detailReply(GROUND, FIRST), detailReply(aFloor({ number: 0 }), FIRST)],
      [`PATCH /api/v1/floors/${GROUND.id}`]: {
        body: { floor: { ...GROUND, label: null } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Edit Floor 0 (Ground)' }));
    expect(formDialog()).toHaveAccessibleName('Edit Floor 0 (Ground)');
    const save = within(formDialog()).getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.clear(within(formDialog()).getByLabelText('Name (optional)'));
    await user.click(save);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.requests.find((r) => r.method === 'PATCH')?.body).toEqual({ label: null });
    expect(screen.getByRole('button', { name: 'Edit Floor 0' })).toBeVisible();
  });

  it('while saving: Escape and Cancel do not close it, and the button says so', async () => {
    let answer: (reply: Reply) => void = () => undefined;
    const { user } = await openBuilding({
      [`GET ${PATH}`]: [detailReply(GROUND), detailReply(GROUND, FIRST)],
      [`POST ${PATH}/floors`]: () =>
        new Promise<Reply>((resolve) => {
          answer = resolve;
        }),
    });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    await user.click(within(formDialog()).getByRole('button', { name: 'Add floor' }));

    expect(await within(formDialog()).findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(within(formDialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(formDialog()).toBeInTheDocument();

    answer({ status: 201, body: { floor: FIRST } });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('Cancel closes the dialog without sending; reopening starts fresh', async () => {
    const { api, user } = await openBuilding({ [`GET ${PATH}`]: detailReply(GROUND) });

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    await user.type(within(formDialog()).getByLabelText('Name (optional)'), 'Terrace');
    await user.click(within(formDialog()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Add floor' }));
    expect(within(formDialog()).getByLabelText('Name (optional)')).toHaveValue('');
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });
});

describe('Floors: archive, unarchive, delete', () => {
  it('archives a floor after asking, with the flats that went with it', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: [
        detailReply(GROUND, FIRST),
        detailReply(GROUND, { ...FIRST, archivedAt: ARCHIVED_AT }),
      ],
      [`POST /api/v1/floors/${FIRST.id}/archive`]: {
        body: { floor: { ...FIRST, archivedAt: ARCHIVED_AT }, cascade: { flats: 4 } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Archive Floor 1' }));
    expect(confirmDialog()).toHaveAccessibleName('Archive Floor 1?');
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Archive floor' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Archived Floor 1, with 4 flats.');
    expect(screen.queryByRole('button', { name: 'Edit Floor 1' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Show archived floors (1)' })).toBeVisible();
  });

  it('ARCHIVE_BLOCKED on a floor shows the reason in the dialog', async () => {
    const message =
      "Can't archive this floor while flats in it have active, notice or draft leases: 101 (floor 1, NOTICE). End or cancel those leases first.";
    const { user } = await openBuilding({
      [`GET ${PATH}`]: detailReply(FIRST),
      [`POST /api/v1/floors/${FIRST.id}/archive`]: refusal(409, 'ARCHIVE_BLOCKED', message),
    });

    await user.click(screen.getByRole('button', { name: 'Archive Floor 1' }));
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Archive floor' }));

    expect(await within(confirmDialog()).findByText(message)).toBeVisible();
  });

  it('unarchives an archived floor', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: [
        detailReply(GROUND, SECOND_ARCHIVED),
        detailReply(GROUND, aFloor({ number: 2 })),
      ],
      [`POST /api/v1/floors/${SECOND_ARCHIVED.id}/unarchive`]: {
        body: { floor: aFloor({ number: 2 }), cascade: { flats: 1 } },
      },
    });

    await user.click(screen.getByRole('checkbox', { name: 'Show archived floors (1)' }));
    await user.click(screen.getByRole('button', { name: 'Unarchive Floor 2' }));
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Unarchive floor' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Unarchived Floor 2, with 1 flat.');
    expect(screen.getByRole('button', { name: 'Edit Floor 2' })).toBeVisible();
  });

  it('deletes a floor after asking', async () => {
    const { user } = await openBuilding({
      [`GET ${PATH}`]: [detailReply(GROUND, FIRST), detailReply(GROUND)],
      [`DELETE /api/v1/floors/${FIRST.id}`]: { status: 204 },
    });

    await user.click(screen.getByRole('button', { name: 'Delete Floor 1' }));
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Delete floor' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Deleted Floor 1.');
    expect(screen.queryByRole('button', { name: 'Edit Floor 1' })).not.toBeInTheDocument();
  });

  it('DELETE_BLOCKED on a floor offers Archive instead', async () => {
    const { api, user } = await openBuilding({
      [`GET ${PATH}`]: [
        detailReply(FIRST),
        detailReply(FIRST),
        detailReply({ ...FIRST, archivedAt: ARCHIVED_AT }),
      ],
      [`DELETE /api/v1/floors/${FIRST.id}`]: refusal(
        409,
        'DELETE_BLOCKED',
        "Can't delete this floor: it has history (leases). Archive it instead.",
      ),
      [`POST /api/v1/floors/${FIRST.id}/archive`]: {
        body: { floor: { ...FIRST, archivedAt: ARCHIVED_AT }, cascade: { flats: 2 } },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Delete Floor 1' }));
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Delete floor' }));
    await within(confirmDialog()).findByText(/it has history/);

    await user.click(within(confirmDialog()).getByRole('button', { name: 'Archive instead' }));
    await waitFor(() => expect(confirmDialog()).toHaveAccessibleName('Archive Floor 1?'));
    await user.click(within(confirmDialog()).getByRole('button', { name: 'Archive floor' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Archived Floor 1, with 2 flats.');
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
});
