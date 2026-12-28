import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { saveFile } from '@/lib/saveFile';
import { mockApi } from '@/test/mockApi';
import {
  MY_INVOICE_ID,
  MY_LEASE_ID,
  myInvoice,
  myInvoiceDetail,
  myLease,
  myLeaseDetail,
  myPayment,
  page,
} from '@/test/portalFixtures';
import { TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

vi.mock('@/lib/saveFile', () => ({ saveFile: vi.fn() }));

const LEASES = 'GET /api/v1/me/leases';
const INVOICES = 'GET /api/v1/me/invoices';
const LEASE = `${LEASES}/${MY_LEASE_ID}`;
const INVOICE = `${INVOICES}/${MY_INVOICE_ID}`;

function open(route: string, routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [LEASES]: page([myLease()]), [INVOICES]: page([]), ...routes });
  return { api, ...renderWithApp(<App />, { route, auth: { user: TEST_TENANT } }) };
}

const section = (heading: string) => {
  const found = screen.getByRole('heading', { name: heading }).closest('section');
  if (found === null) throw new Error(`No section ${heading}`);
  return within(found);
};

describe('Home', () => {
  it('shows what is due, with the total, and the flat', async () => {
    const { api } = open('/my', {
      [INVOICES]: page([
        myInvoice({ overdue: true }),
        myInvoice({ id: 'i2', type: 'DEPOSIT', periodStart: null, balancePaise: 500_050 }),
      ]),
      [LEASES]: page([
        myLease({ id: 'old', status: 'ENDED', moveOutDate: '2026-03-14' }),
        myLease(),
      ]),
    });
    expect(await screen.findByText('₹20,000.50')).toBeVisible();
    const due = section('To pay');
    expect(due.getByRole('link', { name: 'Rent, December 2026' })).toHaveAttribute(
      'href',
      `/my/invoices/${MY_INVOICE_ID}`,
    );
    expect(due.getByText('Overdue')).toBeVisible();
    // The first lease that hasn't ended, wherever it is in the list.
    const home = await screen.findByRole('heading', { name: 'Your home' });
    expect(within(home.closest('section')!).getByRole('link')).toHaveAttribute(
      'href',
      `/my/leases/${MY_LEASE_ID}`,
    );
    expect(section('Your other leases').getByText('Ended')).toBeVisible();
    expect(api.requests.find((r) => r.path.endsWith('/me/invoices'))?.query).toEqual({
      unpaid: 'true',
    });
  });

  it('no total when there are more than one page of them', async () => {
    open('/my', { [INVOICES]: page([myInvoice(), myInvoice({ id: 'i2' })], 'next') });
    expect(await screen.findByRole('link', { name: 'See all of them' })).toBeVisible();
    expect(screen.queryByText(/on 2 invoices/)).toBeNull();
  });

  it('nothing due, and no lease', async () => {
    open('/my', { [LEASES]: page([]) });
    expect(await screen.findByText('Nothing to pay right now.')).toBeVisible();
    expect(await screen.findByText('You have no lease right now.')).toBeVisible();
  });

  it('when one part cannot be read, the other is still there', async () => {
    open('/my', { [INVOICES]: refusal(500, 'INTERNAL') });
    expect(await screen.findByText("Couldn't load what is due")).toBeVisible();
    expect(screen.queryByText('Nothing to pay right now.')).toBeNull();
    expect(await screen.findByRole('link', { name: /^Flat 101/ })).toBeVisible();
  });
});

describe('One lease', () => {
  it('shows what was agreed, who lives there and the address', async () => {
    open(`/my/leases/${MY_LEASE_ID}`, { [LEASE]: { body: { lease: myLeaseDetail() } } });
    expect(
      await screen.findByRole('heading', { name: 'Flat 101, Sunrise Apartments' }),
    ).toBeVisible();
    expect(screen.getByText('₹15,000 a month')).toBeVisible();
    expect(screen.getByText('30 days')).toBeVisible();
    expect(screen.getByText(/One parking space/)).toBeVisible();
    expect(section('Who lives here').getAllByRole('listitem')).toHaveLength(2);
    expect(section('Who lives here').getByText(/Priya Sharma \(you\)/)).toBeVisible();
    expect(section('Address').getByText(/12 MG Road/)).toBeVisible();
    expect(document.title).toBe('Flat 101, Sunrise Apartments · RentFlo');
  });

  it('downloads the agreement', async () => {
    const { user } = open(`/my/leases/${MY_LEASE_ID}`, {
      [LEASE]: { body: { lease: myLeaseDetail() } },
      [`${LEASE}/agreement`]: { text: '%PDF' },
    });
    await user.click(await screen.findByRole('button', { name: 'Download the agreement' }));
    await waitFor(() =>
      expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'lease-agreement-2026-03-15.pdf'),
    );
  });

  it("somebody else's lease is not found", async () => {
    open(`/my/leases/${MY_LEASE_ID}`, { [LEASE]: refusal(404, 'NOT_FOUND') });
    expect(await screen.findByRole('heading', { name: 'Lease not found' })).toBeVisible();
    expect(screen.getByText("There's no lease of yours at this address.")).toBeVisible();
  });
});

describe('Invoices', () => {
  it('lists them, and keeps the filters in the address', async () => {
    const { api, user } = open('/my/invoices', {
      [INVOICES]: page([myInvoice(), myInvoice({ id: 'i2', status: 'PAID', balancePaise: 0 })]),
      [LEASES]: page([myLease(), myLease({ id: MY_INVOICE_ID, startDate: '2025-03-15' })]),
    });
    expect(await screen.findAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Paid')).toBeVisible();

    await user.click(screen.getByRole('link', { name: 'To pay' }));
    await user.selectOptions(
      await screen.findByLabelText('Lease'),
      'Flat 101, Sunrise Apartments, from 15 Mar 2026',
    );
    await waitFor(() =>
      expect(api.requests.at(-1)?.query).toEqual({ unpaid: 'true', leaseId: MY_LEASE_ID }),
    );
  });

  it('one lease: no choice to make', async () => {
    open('/my/invoices');
    expect(await screen.findByText('No invoices yet.')).toBeVisible();
    expect(screen.queryByLabelText('Lease')).toBeNull();
  });

  it('one invoice: its lines, reductions and payments, and the PDF', async () => {
    const { user } = open(`/my/invoices/${MY_INVOICE_ID}`, {
      [INVOICE]: {
        body: {
          invoice: myInvoiceDetail({
            status: 'PARTIALLY_PAID',
            paidPaise: 700_000,
            balancePaise: 800_000,
            pendingPaise: 300_000,
            daysBilled: 17,
            creditNotes: [
              {
                number: 'CN-2026-000001',
                amountPaise: 100_000,
                reason: 'No water for a day',
                occurredOn: '2026-12-03',
              },
            ],
            payments: [
              myPayment({ amountPaise: 700_000 }),
              myPayment({
                id: 'p2',
                status: 'PENDING',
                amountPaise: 300_000,
                payer: { name: 'Rohan Mehta', isMe: false },
                paidOn: null,
              }),
            ],
          }),
        },
      },
      [`${INVOICE}/pdf`]: { text: '%PDF' },
    });
    expect(await screen.findByRole('heading', { name: 'Rent, December 2026' })).toBeVisible();
    expect(screen.getByText('₹8,000')).toBeVisible();
    expect(screen.getByText('Billed for 17 of 31 days.')).toBeVisible();
    expect(section('Reductions').getByText('No water for a day')).toBeVisible();
    const payments = section('Payments');
    expect(payments.getByText('Received')).toBeVisible();
    expect(payments.getByText('Rohan Mehta is paying ₹3,000 now.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Download the invoice' }));
    await waitFor(() =>
      expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'INV-2026-000012.pdf'),
    );
  });

  it('a PDF that has to wait says so, and counts down', async () => {
    const { user } = open(`/my/invoices/${MY_INVOICE_ID}`, {
      [INVOICE]: { body: { invoice: myInvoiceDetail() } },
      [`${INVOICE}/pdf`]: {
        ...refusal(429, 'RATE_LIMITED', 'Too many PDFs.'),
        headers: { 'Retry-After': '20' },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Download the invoice' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many PDFs.');
    expect(screen.getByRole('button', { name: /^Try again in \d+ s$/ })).toBeDisabled();
  });

  it('void: nothing to pay', async () => {
    open(`/my/invoices/${MY_INVOICE_ID}`, {
      [INVOICE]: { body: { invoice: myInvoiceDetail({ status: 'VOID', balancePaise: 0 }) } },
    });
    expect(await screen.findByText(/There is nothing to pay/)).toBeVisible();
    expect(screen.queryByText(/due 5 Dec/)).toBeNull();
  });
});

describe('getting around with a keyboard or a screen reader', () => {
  it('a page opened from a link has the focus on its heading, and names the tab', async () => {
    const { user } = open('/my');
    expect(document.title).toBe('Welcome, Priya Sharma · RentFlo');
    expect(document.body).toHaveFocus(); // the first page of the tab: the browser's own start

    await user.tab();
    expect(screen.getByRole('link', { name: 'Skip to the content' })).toHaveFocus();
    await user.click(screen.getByRole('link', { name: 'Invoices' }));
    expect(screen.getByRole('heading', { name: 'Invoices' })).toHaveFocus();
    expect(document.title).toBe('Invoices · RentFlo');
  });
});
