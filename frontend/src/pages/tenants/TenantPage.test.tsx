import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { TenantDetail } from '@/api/tenants';
import { aLease, aTenant, FLAT_ID, TENANT_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/tenants/${TENANT_ID}`;
const SETTINGS = {
  body: {
    settings: {
      businessName: 'Sunrise Homes',
      businessAddress: null,
      invoiceGenerationDay: 1,
      invoiceDueDay: 5,
      timezone: 'Asia/Kolkata',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  },
};
const page = (tenant: Partial<TenantDetail> = {}, leases: unknown[] = []): Reply => ({
  body: { tenant: aTenant(tenant), leases },
});

const WITH_PASSWORD = { hasPassword: true, accountStatus: 'ACTIVE', invite: null } as const;
const LOGIN_OFF = { loginEnabled: false, accountStatus: 'DISABLED', invite: null } as const;
const ARCHIVED = { ...LOGIN_OFF, archivedAt: '2026-12-24T10:00:00.000Z' };

async function open(gets: Reply | Reply[], routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ 'GET /api/v1/settings': SETTINGS, [`GET ${PATH}`]: gets, ...routes });
  const view = renderWithApp(<App />, { route: `/tenants/${TENANT_ID}` });
  await screen.findByRole('heading', { name: 'Priya Sharma' });
  return { api, ...view };
}

// Presses the page's button, then the dialog's.
async function act(user: Awaited<ReturnType<typeof open>>['user'], name: string, confirm: string) {
  await user.click(screen.getByRole('button', { name }));
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: confirm }));
}
const dialogGone = () =>
  waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
// The actions offered on the page (its own buttons, not the header's).
const actions = () =>
  within(screen.getByRole('main'))
    .getAllByRole('button')
    .map((b) => b.textContent);

describe('Tenant page', () => {
  it("shows them, their leases with their role, and times in the Owner's zone", async () => {
    await open(
      page({ emergencyContactName: 'Meera', emergencyContactPhone: '+919123456789' }, [
        { ...aLease(), role: 'CO_TENANT' },
      ]),
    );
    expect(screen.getByText('+91 98765 43210')).toBeVisible();
    expect(screen.getByText('Meera, +91 91234 56789')).toBeVisible();
    expect(screen.getByText('Never')).toBeVisible();
    // 20:00 UTC on 31 December is already 1 January in India.
    expect(await screen.findByText(/^1 Jan 2027/)).toBeVisible();
    const flat = screen.getByRole('link', { name: /^101, / });
    expect(flat).toHaveAttribute('href', `/flats/${FLAT_ID}`);
    expect(flat.closest('tr')).toHaveTextContent('Co-tenant');
  });

  it.each<[string, Partial<TenantDetail>, string[]]>([
    ['invited', {}, ['Send a new invite', 'Turn off login', 'Archive']],
    [
      'never invited',
      { accountStatus: 'NO_INVITE', invite: null },
      ['Send invite', 'Turn off login', 'Archive'],
    ],
    ['with a password', WITH_PASSWORD, ['Turn off login', 'Archive']],
    ['login off', LOGIN_OFF, ['Turn on login', 'Archive']],
    ['archived', ARCHIVED, ['Unarchive']],
  ])('%s: offers what the server would accept', async (_, tenant, expected) => {
    await open(page(tenant));
    expect(actions()).toEqual(expected);
  });

  it('sends a new invite', async () => {
    const { api, user } = await open(page(), {
      [`POST ${PATH}/invite`]: { body: { invite: { expiresAt: 'x', emailSent: true } } },
    });
    await act(user, 'Send a new invite', 'Send invite');
    await dialogGone();
    expectNotice('Emailed an invite to priya@example.com.');
    // Read again, for the new expiry.
    expect(api.requests.filter((r) => r.method === 'GET' && r.path === PATH)).toHaveLength(2);
  });

  it('an invite email that fails keeps the dialog open with the reason', async () => {
    const message = 'The invite was saved but the email could not be sent. Please try again.';
    const { user } = await open(page(), {
      [`POST ${PATH}/invite`]: refusal(502, 'EMAIL_SEND_FAILED', message),
    });
    await act(user, 'Send a new invite', 'Send invite');
    expect(await within(screen.getByRole('alertdialog')).findByText(message)).toBeVisible();
  });

  it.each([
    [true, "Turned off Priya Sharma's login. They have been logged out everywhere."],
    [
      false,
      "Turned off Priya Sharma's login. They can't log in again, but a page they already have open may work for up to 15 minutes.",
    ],
  ])('turns their login off (sessionsRevoked %s)', async (sessionsRevoked, notice) => {
    const { user } = await open([page(WITH_PASSWORD), page(LOGIN_OFF)], {
      [`POST ${PATH}/disable-login`]: { body: { tenant: aTenant(LOGIN_OFF), sessionsRevoked } },
    });
    await act(user, 'Turn off login', 'Turn off login');
    await dialogGone();
    expectNotice(notice);
    expect(actions()).toEqual(['Turn on login', 'Archive']);
  });

  it.each([
    [true, "Turned on Priya Sharma's login."],
    [false, "Turned on Priya Sharma's login. They have no password yet: send them an invite."],
  ])('turns it on again (hasPassword %s)', async (hasPassword, notice) => {
    const { user } = await open(page({ ...LOGIN_OFF, hasPassword }), {
      [`POST ${PATH}/enable-login`]: { body: { tenant: aTenant({ hasPassword }) } },
    });
    await act(user, 'Turn on login', 'Turn on login');
    await dialogGone();
    expectNotice(notice);
  });

  it('archives, then unarchives with the login still off', async () => {
    const { user } = await open([page(WITH_PASSWORD), page(ARCHIVED), page(LOGIN_OFF)], {
      [`POST ${PATH}/archive`]: { body: { tenant: aTenant(ARCHIVED), sessionsRevoked: true } },
      [`POST ${PATH}/unarchive`]: { body: { tenant: aTenant(LOGIN_OFF) } },
    });
    await act(user, 'Archive', 'Archive tenant');
    await dialogGone();
    expectNotice('Archived Priya Sharma. They have been logged out everywhere.');
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();

    await act(user, 'Unarchive', 'Unarchive tenant');
    await dialogGone();
    expectNotice(
      'Unarchived Priya Sharma. Their login is still off: turn it on when they need it.',
    );
  });

  it('ARCHIVE_BLOCKED says why, in the dialog', async () => {
    const message = "Can't archive this tenant: they are on an active lease (101, Sunrise).";
    const { user } = await open(page(WITH_PASSWORD), {
      [`POST ${PATH}/archive`]: refusal(409, 'ARCHIVE_BLOCKED', message),
    });
    await act(user, 'Archive', 'Archive tenant');
    expect(await within(screen.getByRole('alertdialog')).findByText(message)).toBeVisible();
  });

  it('an unknown tenant says so', async () => {
    mockApi({ [`GET ${PATH}`]: refusal(404, 'NOT_FOUND', 'Tenant not found') });
    renderWithApp(<App />, { route: `/tenants/${TENANT_ID}` });
    expect(await screen.findByRole('heading', { name: 'Tenant not found' })).toBeVisible();
  });
});
