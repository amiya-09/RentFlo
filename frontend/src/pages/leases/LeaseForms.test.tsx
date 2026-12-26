import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { FlatListItem } from '@/api/property';
import { aDraftLease, aFlat, aLeaseDetail, aTenant, FLAT_ID, LEASE_ID } from '@/test/fixtures';
import { mockApi } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';

const ONE = `/api/v1/leases/${LEASE_ID}`;
const flatRow = (overrides: Partial<FlatListItem>): FlatListItem => ({
  ...aFlat(),
  currentLease: null,
  ...overrides,
});
const FLATS = [
  flatRow({ defaultRentPaise: 1_500_000, defaultDepositPaise: 3_000_000 }),
  flatRow({ id: 'a2', number: '102', occupied: true, defaultRentPaise: 2_000_000 }),
];
const person = (id: string, name: string) => ({
  ...aTenant({ id, name, email: `${id}@example.com` }),
  liveLeases: [],
});
const TENANTS = [
  person('t1', 'Priya Sharma'),
  person('t2', 'Ravi Kumar'),
  person('t3', 'Meera Rao'),
];

function api(routes: Parameters<typeof mockApi>[0]) {
  return mockApi({
    'GET /api/v1/flats': { body: { items: FLATS, nextCursor: null } },
    'GET /api/v1/tenants': { body: { items: TENANTS, nextCursor: null } },
    ...routes,
  });
}
// A date input takes its whole value at once.
const setDate = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const invalid = (details: { path: (string | number)[]; message: string }[]) => ({
  status: 400,
  body: { error: { message: 'Validation failed', details } },
});

describe('New lease', () => {
  async function open(routes: Parameters<typeof mockApi>[0] = {}, route = '/leases/new') {
    const requests = api(routes).requests;
    const view = renderWithApp(<App />, { route });
    await screen.findByLabelText('Flat');
    await screen.findByRole('button', { name: 'Add Priya Sharma' });
    return { requests, ...view };
  }
  const add = (user: UserEvent, name: string) =>
    user.click(screen.getByRole('button', { name: `Add ${name}` }));
  const save = (user: UserEvent) => user.click(screen.getByRole('button', { name: 'Save draft' }));

  it("fills in the flat's usual amounts, and sends the draft in paise", async () => {
    const lease = aDraftLease();
    const { user, requests } = await open(
      {
        'POST /api/v1/leases': {
          status: 201,
          body: {
            lease,
            warnings: [{ code: 'FLAT_OCCUPIED', message: 'Flat 101 already has a live lease.' }],
          },
        },
        [`GET ${ONE}`]: { body: { lease } },
      },
      `/leases/new?flatId=${FLAT_ID}`,
    );
    expect(screen.getByLabelText('Monthly rent')).toHaveValue('15000');
    expect(screen.getByLabelText('Deposit')).toHaveValue('30000');

    await add(user, 'Priya Sharma');
    await add(user, 'Ravi Kumar');
    setDate('First day', '2027-01-01');
    await user.click(screen.getByRole('button', { name: '11 months' }));
    expect(screen.getByLabelText('Last day')).toHaveValue('2027-11-30');
    expect(screen.getByText('11 months, both days included.')).toBeVisible();
    await user.clear(screen.getByLabelText('Monthly rent'));
    await user.type(screen.getByLabelText('Monthly rent'), '16,500.50');
    await save(user);

    expect(await screen.findByRole('heading', { name: /^Lease of 101/ })).toBeVisible();
    expectNotice('Saved the draft. Check it, then activate it when the terms are agreed.');
    expect(screen.getByText('Flat 101 already has a live lease.')).toBeVisible();
    expect(requests.find((r) => r.method === 'POST')?.body).toEqual({
      flatId: FLAT_ID,
      primaryTenantId: 't1',
      coTenantIds: ['t2'],
      startDate: '2027-01-01',
      endDate: '2027-11-30',
      monthlyRentPaise: 1_650_050,
      depositPaise: 3_000_000,
      noticePeriodDays: 30,
    });
  });

  it('another flat brings its own amounts, but keeps one the Owner typed', async () => {
    const { user } = await open();
    const flat = screen.getByLabelText('Flat');
    expect(screen.getByRole('option', { name: '102 (occupied)' })).toBeInTheDocument();

    await user.selectOptions(flat, '101');
    await user.clear(screen.getByLabelText('Monthly rent'));
    await user.type(screen.getByLabelText('Monthly rent'), '17000');
    await user.selectOptions(flat, '102 (occupied)');
    expect(screen.getByLabelText('Monthly rent')).toHaveValue('17000');
    // 102 has no usual deposit: blank, not 101's.
    expect(screen.getByLabelText('Deposit')).toHaveValue('');
  });

  it('asks for everything it needs before sending', async () => {
    const { user, requests } = await open();
    await save(user);
    expect(await screen.findByText('Choose a flat.')).toBeVisible();
    expect(screen.getByText('Choose at least one tenant.')).toBeVisible();
    expect(screen.getByText('Enter the first day.')).toBeVisible();
    expect(screen.getByText('Enter the last day.')).toBeVisible();
    expect(screen.getAllByText('Enter an amount.')).toHaveLength(2);
    expect(requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('puts a refusal about one tenant beside them, and one about the flat under it', async () => {
    const { user } = await open(
      {
        'POST /api/v1/leases': invalid([
          { path: ['coTenantIds', 0], message: 'Ravi Kumar is archived. Unarchive them first.' },
          { path: ['flatId'], message: 'Flat 101 is archived. Unarchive it first.' },
        ]),
      },
      `/leases/new?flatId=${FLAT_ID}`,
    );
    await add(user, 'Priya Sharma');
    await add(user, 'Ravi Kumar');
    setDate('First day', '2027-01-01');
    setDate('Last day', '2027-12-31');
    await save(user);

    const ravi = (await screen.findByText(/Ravi Kumar is archived/)).closest('li');
    expect(ravi).toContainElement(screen.getByRole('button', { name: 'Remove Ravi Kumar' }));
    expect(fieldOf('Flat')).toHaveTextContent('Flat 101 is archived.');

    await user.click(screen.getByRole('button', { name: 'Remove Ravi Kumar' }));
    expect(screen.queryByText(/Ravi Kumar is archived/)).not.toBeInTheDocument();
  });

  it('searches with Enter without sending the form', async () => {
    const { user, requests } = await open();
    await user.type(screen.getByRole('searchbox'), 'rao{Enter}');
    await waitFor(() => expect(requests.at(-1)?.query).toMatchObject({ search: 'rao' }));
    expect(requests.some((r) => r.method === 'POST')).toBe(false);
    expect(screen.queryByText('Choose a flat.')).not.toBeInTheDocument();
  });
});

describe('Edit a draft', () => {
  async function open(lease = aDraftLease({ terms: 'No pets' }), routes = {}) {
    const { requests } = api({ [`GET ${ONE}`]: { body: { lease } }, ...routes });
    const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/edit` });
    await screen.findByRole('link', { name: /^Flat 101/ });
    return { requests, ...view };
  }

  it('sends only the changed terms, never the flat or the tenants', async () => {
    const saved = aDraftLease();
    const { user, requests } = await open(undefined, {
      [`PATCH ${ONE}`]: { body: { lease: saved, warnings: [] } },
    });
    expect(screen.queryByLabelText('Flat')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    await user.clear(screen.getByLabelText('Deposit'));
    await user.type(screen.getByLabelText('Deposit'), '0');
    await user.clear(screen.getByLabelText('Other terms (optional)'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expectNotice('Saved the draft.');
    expect(requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      depositPaise: 0,
      terms: null,
    });
  });

  it("a renewal says what its first day does, and shows the server's refusal under it", async () => {
    const message = 'A renewal must start after the start date of the lease it renews (2026-01-01)';
    const { user } = await open(
      aDraftLease({
        startDate: '2027-01-01',
        endDate: '2027-12-31',
        previousLease: {
          id: 'c0',
          status: 'ACTIVE',
          startDate: '2026-01-01',
          moveOutDate: null,
          endReason: null,
        },
      }),
      { [`PATCH ${ONE}`]: invalid([{ path: ['startDate'], message }]) },
    );
    expect(
      screen.getByText(/activating it ends the current lease on the day before/),
    ).toBeVisible();
    setDate('First day', '2025-12-01');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(message);
    expect(fieldOf('First day')).toHaveTextContent(message);
  });

  it('an active lease has no form', async () => {
    await open(aLeaseDetail());
    expect(screen.getByText(/isn't possible for this lease as it is now/)).toBeVisible();
    expect(screen.queryByLabelText('Monthly rent')).not.toBeInTheDocument();
  });
});

describe('Change tenants', () => {
  it('swaps the primary tenant, removes one and adds one', async () => {
    const [priya] = aDraftLease().tenants;
    if (priya === undefined) throw new Error('fixture');
    const lease = aDraftLease({
      tenants: [
        { ...priya, id: 't1' },
        { ...priya, id: 't2', name: 'Ravi Kumar', role: 'CO_TENANT' },
      ],
    });
    const { requests } = api({
      [`GET ${ONE}`]: { body: { lease } },
      [`PUT ${ONE}/tenants`]: { body: { lease, warnings: [] } },
    });
    const { user } = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/tenants` });
    const onLease = await screen.findByRole('list', { name: 'On this lease' });
    expect(screen.getByRole('button', { name: 'Save tenants' })).toBeDisabled();
    // People already on the lease aren't offered again.
    await user.click(await screen.findByRole('button', { name: 'Add Meera Rao' }));
    expect(screen.queryByRole('button', { name: 'Add Priya Sharma' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Make Ravi Kumar primary' }));
    expect(within(onLease).getAllByRole('listitem')[0]).toHaveTextContent('Ravi Kumar');
    await user.click(screen.getByRole('button', { name: 'Remove Priya Sharma' }));
    await user.click(screen.getByRole('button', { name: 'Save tenants' }));

    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expectNotice('Changed the tenants.');
    expect(requests.find((r) => r.method === 'PUT')?.body).toEqual({
      primaryTenantId: 't2',
      coTenantIds: ['t3'],
    });
  });
});
