import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aTenant, TENANT_ID } from '@/test/fixtures';
import { mockApi } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const ONE = `/api/v1/tenants/${TENANT_ID}`;
const CREATE = 'POST /api/v1/tenants';
const PAGE = { body: { tenant: aTenant(), leases: [] } };

describe('Add a tenant', () => {
  function open(routes: Parameters<typeof mockApi>[0]) {
    const api = mockApi({ [`GET ${ONE}`]: PAGE, ...routes });
    return { api, ...renderWithApp(<App />, { route: '/tenants/new' }) };
  }
  async function fill(user: ReturnType<typeof open>['user'], phone = '') {
    await user.type(screen.getByLabelText('Name'), 'Priya Sharma');
    await user.type(screen.getByLabelText('Email'), 'priya@example.com');
    if (phone !== '') await user.type(screen.getByLabelText('Mobile number (optional)'), phone);
  }
  const submit = (user: ReturnType<typeof open>['user']) =>
    user.click(screen.getByRole('button', { name: 'Add tenant' }));

  it.each([
    [true, 'Added Priya Sharma, and emailed an invite to priya@example.com.'],
    [
      false,
      "Added Priya Sharma, but the invite email couldn't be sent. Send a new invite from this page.",
    ],
  ])('adds and invites them; emailSent %s says so', async (emailSent, notice) => {
    const { api, user } = open({
      [CREATE]: {
        status: 201,
        body: { tenant: aTenant(), invite: { expiresAt: '2026-12-31T20:00:00.000Z', emailSent } },
      },
    });
    await fill(user, '98765 43210');
    await submit(user);

    expect(await screen.findByRole('heading', { name: 'Priya Sharma' })).toBeVisible();
    expectNotice(notice);
    expect(api.requests[0]?.body).toEqual({
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: '+919876543210',
      sendInvite: true,
    });
  });

  it('without the invite, and without a phone', async () => {
    const { api, user } = open({
      [CREATE]: { status: 201, body: { tenant: aTenant(), invite: null } },
    });
    await fill(user);
    await user.click(screen.getByLabelText('Email them an invite to set their password'));
    await submit(user);

    await screen.findByRole('heading', { name: 'Priya Sharma' });
    expectNotice(
      "Added Priya Sharma. No invite was sent: send one from this page when you're ready.",
    );
    expect(api.requests[0]?.body).toEqual({
      name: 'Priya Sharma',
      email: 'priya@example.com',
      sendInvite: false,
    });
  });

  it('an email already taken is said under it, with a link to whoever has it', async () => {
    const message = 'This email belongs to an archived tenant. Unarchive them instead.';
    const { user } = open({ [CREATE]: refusal(409, 'EMAIL_TAKEN', message) });
    await fill(user);
    await submit(user);

    await screen.findByText(message);
    expect(fieldOf('Email')).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.getByRole('link', { name: /Find this tenant/ })).toHaveAttribute(
      'href',
      '/tenants?search=priya%40example.com&archived=true',
    );
  });

  it('checks the fields before sending', async () => {
    const { api, user } = open({});
    await user.type(screen.getByLabelText('Mobile number (optional)'), '123');
    await submit(user);
    expect(await screen.findByText('Enter their name.')).toBeVisible();
    expect(screen.getByText('Enter their email address.')).toBeVisible();
    expect(screen.getByText('Enter a 10-digit Indian mobile number.')).toBeVisible();
    expect(api.requests).toEqual([]);
  });
});

describe('Edit a tenant', () => {
  async function open(tenant = aTenant({ notes: 'Pays late' }), patch = {}) {
    const api = mockApi({ [`GET ${ONE}`]: { body: { tenant, leases: [] } }, ...patch });
    const view = renderWithApp(<App />, { route: `/tenants/${TENANT_ID}/edit` });
    await screen.findByText(/^They log in with|^This tenant is archived/);
    return { api, ...view };
  }
  const patches = (api: Awaited<ReturnType<typeof open>>['api']) =>
    api.requests.filter((r) => r.method === 'PATCH').map((r) => r.body);

  it('sends only what changed; a cleared field is null', async () => {
    const { api, user } = await open(undefined, {
      [`PATCH ${ONE}`]: { body: { tenant: aTenant() } },
    });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(screen.getByLabelText('Mobile number (optional)')).toHaveValue('+91 98765 43210');

    await user.clear(screen.getByLabelText('Notes (optional)'));
    await user.type(screen.getByLabelText('Occupation (optional)'), 'Teacher');
    await user.type(screen.getByLabelText("Emergency contact's mobile (optional)"), '09123456789');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await screen.findByRole('heading', { name: 'Priya Sharma' });
    expectNotice('Saved Priya Sharma.');
    expect(patches(api)).toEqual([
      { notes: null, occupation: 'Teacher', emergencyContactPhone: '+919123456789' },
    ]);
  });

  it("puts the server's refusal under its field", async () => {
    const { user } = await open(undefined, {
      [`PATCH ${ONE}`]: {
        status: 400,
        body: {
          error: {
            message: 'Invalid request',
            details: [{ path: ['occupation'], message: 'Too odd' }],
          },
        },
      },
    });
    await user.type(screen.getByLabelText('Occupation (optional)'), 'x');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Too odd');
    expect(fieldOf('Occupation (optional)')).toHaveTextContent('Too odd');
  });

  it('an archived tenant has no form', async () => {
    await open(aTenant({ archivedAt: '2026-12-24T10:00:00.000Z' }));
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Priya Sharma' })).toBeVisible();
  });
});
