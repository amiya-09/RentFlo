import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import { aDraftLease, aLeaseDetail, anInvoice, aPayment, LEASE_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/leases/${LEASE_ID}`;

async function open(get: Reply | Reply[], routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [`GET ${PATH}`]: get, ...routes });
  const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}` });
  await screen.findByRole('heading', { name: 'Lease of 101, Sunrise Apartments' });
  return { api, ...view };
}
const dialog = () => screen.getByRole('alertdialog');

describe('Lease page', () => {
  it('shows the terms, the people and the money', async () => {
    await open({
      body: {
        lease: aLeaseDetail({
          creditBalancePaise: 50_000,
          deposit: {
            id: 'e1',
            status: 'PENDING',
            balancePaise: 1_000_000,
            requiredPaise: 3_000_000,
            invoiceId: null,
          },
          invoices: [anInvoice({ overdue: true })],
          invoiceSummary: {
            count: 14,
            unpaidCount: 2,
            overdueCount: 1,
            outstandingPaise: 3_500_000,
          },
          payments: [aPayment()],
        }),
      },
    });
    expect(screen.getByText('1 Jan 2026 – 31 Dec 2026 (12 months)')).toBeVisible();
    expect(screen.getByText('30 days')).toBeVisible();
    expect(screen.getByText('₹35,000 on 2 invoices, 1 overdue')).toBeVisible();
    const deposit = screen.getByRole('link', { name: '₹10,000 of ₹30,000' });
    expect(deposit).toHaveAttribute('href', '/deposits/e1');
    expect(deposit.parentElement).toHaveTextContent('Not fully collected');
    expect(screen.getByRole('link', { name: '₹500' })).toHaveAttribute(
      'href',
      `/leases/${LEASE_ID}/credit`,
    );
    const invoice = screen.getAllByText('INV-2026-000001')[0]?.closest('tr');
    expect(invoice).toHaveTextContent('Rent, December 2026');
    expect(invoice).toHaveTextContent('Overdue');
    expect(screen.getByText('The latest 1 of 14.')).toBeVisible();
    expect(screen.getByText('Cash').closest('tr')).toHaveTextContent('Priya Sharma');
  });

  it('an ended lease says when and why, and links to its renewal', async () => {
    await open({
      body: {
        lease: aLeaseDetail({
          status: 'ENDED',
          moveOutDate: '2026-11-30',
          endReason: 'RENEWED',
          endNote: 'Renewed: the renewal starts on 2026-12-01',
          renewedBy: { id: 'c9', status: 'ACTIVE', startDate: '2026-12-01' },
          allowedActions: [],
        }),
      },
    });
    expect(screen.getByText('30 Nov 2026')).toBeVisible();
    expect(screen.getByText('Renewed')).toBeVisible();
    expect(screen.getByRole('link', { name: 'lease from 1 Dec 2026' })).toHaveAttribute(
      'href',
      '/leases/c9',
    );
  });

  it('offers only what the server lists, and no money on a draft', async () => {
    await open({ body: { lease: aDraftLease({ allowedActions: ['CANCEL'] }) } });
    expect(screen.getByRole('button', { name: 'Cancel draft' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Money' })).not.toBeInTheDocument();
  });

  it('cancels a draft, showing the answer without reading it again', async () => {
    const { api, user } = await open(
      { body: { lease: aDraftLease() } },
      {
        [`POST ${PATH}/cancel`]: {
          body: { lease: aDraftLease({ status: 'CANCELLED', allowedActions: [] }) },
        },
      },
    );
    await user.click(screen.getByRole('button', { name: 'Cancel draft' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel draft' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expectNotice('Cancelled the draft.');
    expect(screen.getByText('Cancelled')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    expect(api.requests.filter((r) => r.method === 'GET')).toHaveLength(1);
  });

  it('a refusal stays in the dialog, and the page reads the lease again', async () => {
    const message = 'This lease is ACTIVE. Only a DRAFT lease can be cancelled.';
    const { user } = await open(
      [{ body: { lease: aDraftLease() } }, { body: { lease: aLeaseDetail() } }],
      { [`POST ${PATH}/cancel`]: refusal(409, 'INVALID_STATUS', message) },
    );
    await user.click(screen.getByRole('button', { name: 'Cancel draft' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel draft' }));
    expect(await within(dialog()).findByText(message)).toBeVisible();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('an unknown lease says so', async () => {
    mockApi({ [`GET ${PATH}`]: refusal(404, 'NOT_FOUND', 'Lease not found') });
    renderWithApp(<App />, { route: `/leases/${LEASE_ID}` });
    expect(await screen.findByRole('heading', { name: 'Lease not found' })).toBeVisible();
  });

  it('links to ending, the deposit and backing out when the server allows them', async () => {
    await open({
      body: { lease: aLeaseDetail({ allowedActions: ['END', 'CHANGE_DEPOSIT', 'BACK_OUT'] }) },
    });
    const to = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
    expect(to('End lease')).toBe(`/leases/${LEASE_ID}/end`);
    expect(to('Change deposit')).toBe(`/leases/${LEASE_ID}/deposit`);
    expect(to('They backed out')).toBe(`/leases/${LEASE_ID}/back-out`);
    expect(screen.queryByRole('link', { name: 'Record notice' })).not.toBeInTheDocument();
  });
});
