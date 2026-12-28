import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { anInvoice, anInvoiceDetail, aPayment, INVOICE_ID, LEASE_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

type Routes = Parameters<typeof mockApi>[0];
const PATH = `/api/v1/invoices/${INVOICE_ID}`;

async function open(get: Reply | Reply[], routes: Routes = {}, page = '') {
  const api = mockApi({
    [`GET ${PATH}`]: get,
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    ...routes,
  });
  const view = renderWithApp(<App />, { route: `/invoices/${INVOICE_ID}${page}` });
  await screen.findByText(/INV-2026-000001/);
  const posts = () => api.requests.filter((r) => r.method === 'POST');
  return { api, posts, ...view };
}
const reply = (overrides: Parameters<typeof anInvoiceDetail>[0] = {}): Reply => ({
  body: { invoice: anInvoiceDetail(overrides) },
});
const detail = (term: string) => screen.getByText(term, { selector: 'dt' }).nextSibling;

describe('Invoices list', () => {
  const PRIYA = anInvoice({ overdue: true, status: 'PARTIALLY_PAID', balancePaise: 500_050 });

  it('shows each invoice, whose it is and what is owed', async () => {
    mockApi({
      'GET /api/v1/invoices': { body: { items: [PRIYA], nextCursor: null } },
      'GET /api/v1/buildings': { body: { items: [], nextCursor: null } },
      'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    });
    renderWithApp(<App />, { route: '/invoices' });
    const link = await screen.findByRole('link', { name: 'INV-2026-000001' });
    expect(link).toHaveAttribute('href', `/invoices/${INVOICE_ID}`);
    const row = link.closest('tr');
    expect(row).toHaveTextContent('Rent, December 2026');
    expect(row).toHaveTextContent('Part paidOverdue');
    expect(row).toHaveTextContent('₹15,000₹5,000.50');
    expect(within(row as HTMLElement).getByRole('link', { name: 'Priya Sharma' })).toBeVisible();
  });

  it('takes its filters from the address, and leaves out what the API would refuse', async () => {
    const api = mockApi({
      'GET /api/v1/invoices': { body: { items: [], nextCursor: null } },
      'GET /api/v1/buildings': { body: { items: [], nextCursor: null } },
      'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    });
    const { user } = renderWithApp(<App />, {
      route: `/invoices?leaseId=${LEASE_ID}&type=RENT&status=LATE&month=2020-13`,
    });
    expect(await screen.findByText('No invoices match these filters.')).toBeVisible();
    const queries = () =>
      api.requests.filter((r) => r.path === '/api/v1/invoices').map((r) => r.query);
    expect(queries().at(-1)).toEqual({ leaseId: LEASE_ID, type: 'RENT' });

    await user.click(screen.getByLabelText('Overdue only'));
    await user.selectOptions(screen.getByLabelText('Status'), 'Part paid');
    await waitFor(() =>
      expect(queries().at(-1)).toEqual({
        leaseId: LEASE_ID,
        type: 'RENT',
        overdue: 'true',
        status: 'PARTIALLY_PAID',
      }),
    );
  });
});

describe('Invoice page', () => {
  it('shows the money, the lines, the credit notes and the payments', async () => {
    await open(
      reply({
        status: 'PARTIALLY_PAID',
        paidPaise: 700_000,
        balancePaise: 800_000,
        pendingPaise: 300_000,
        payments: [aPayment({ amountPaise: 700_000 })],
        creditNotes: [
          {
            id: 'n1',
            number: 'CN-2026-000001',
            amountPaise: 200_000,
            reason: 'Lift out of order',
            occurredOn: '2026-12-10',
            createdAt: '2026-12-10T10:00:00.000Z',
          },
        ],
      }),
    );
    expect(detail('Still owed')).toHaveTextContent('₹8,000');
    expect(detail('Being paid online now')).toHaveTextContent('₹3,000');
    expect(detail('Days billed')).toHaveTextContent('31 of 31');
    expect(screen.getByText('Rent for December 2026').closest('tr')).toHaveTextContent('₹15,000');
    expect(screen.getByText('CN-2026-000001').closest('tr')).toHaveTextContent('Lift out of order');
    expect(screen.getByText('Cash').closest('tr')).toHaveTextContent('₹7,000');
  });

  it('offers only what the server lists', async () => {
    await open(reply({ status: 'CLOSED', type: 'DEPOSIT', allowedActions: [] }));
    expect(screen.queryByRole('link', { name: 'Issue credit note' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Void' })).not.toBeInTheDocument();
    expect(screen.getByText(/stopped being collected on this invoice/)).toBeVisible();
  });

  it('says a voided rent month is waived before the click, and offers a charge after it', async () => {
    const { posts, user } = await open(reply(), {
      [`POST ${PATH}/void`]: {
        body: {
          invoice: anInvoiceDetail({ status: 'VOID', balancePaise: 0, allowedActions: [] }),
          warnings: [{ code: 'RENT_MONTH_WAIVED', message: 'December is waived.' }],
        },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Void' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent("The rent for December 2026 can't be billed again");
    await user.click(within(dialog).getByRole('button', { name: 'Void invoice' }));
    expect(await within(dialog).findByText('Say why.')).toBeVisible();
    expect(posts()).toEqual([]);

    await user.type(within(dialog).getByLabelText('Reason'), 'Billed by mistake');
    await user.click(within(dialog).getByRole('button', { name: 'Void invoice' }));
    expect(
      await within(dialog).findByText('Voided INV-2026-000001. Nothing is owed on it.'),
    ).toBeVisible();
    expect(posts().map((r) => r.body)).toEqual([{ reason: 'Billed by mistake' }]);
    expect(within(dialog).getByRole('link', { name: 'Raise a charge' })).toHaveAttribute(
      'href',
      `/leases/${LEASE_ID}/charge`,
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Void')).toBeVisible();
  });

  it('a refused void stays in the dialog with its reason', async () => {
    const { user } = await open([reply(), reply({ allowedActions: [] })], {
      [`POST ${PATH}/void`]: refusal(409, 'VOID_BLOCKED', 'It has been paid.'),
    });
    await user.click(screen.getByRole('button', { name: 'Void' }));
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(screen.getByRole('button', { name: 'Void invoice' }));
    expect(await within(screen.getByRole('dialog')).findByText('It has been paid.')).toBeVisible();
    // Refused means the page was out of date, so the invoice is read again.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Void', hidden: true })).not.toBeInTheDocument(),
    );
  });

  it("shows the write's own answer at once, not only when the invoice has been read again", async () => {
    const VOID = anInvoiceDetail({ status: 'VOID', balancePaise: 0, allowedActions: [] });
    const never = new Promise<Reply>(() => {});
    const { user } = await open(
      {},
      {
        [`GET ${PATH}`]: vi.fn().mockResolvedValueOnce(reply()).mockReturnValue(never),
        [`POST ${PATH}/void`]: { body: { invoice: VOID, warnings: [] } },
      },
    );
    await user.click(screen.getByRole('button', { name: 'Void' }));
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(screen.getByRole('button', { name: 'Void invoice' }));
    await screen.findByText('Voided INV-2026-000001. Nothing is owed on it.');
    await user.keyboard('{Escape}');
    expect(detail('Still owed')).toHaveTextContent('₹0');
  });
});

describe('Credit note', () => {
  const issued = {
    creditNote: { id: 'n', number: 'CN-2026-000001', amountPaise: 150_050 },
    invoice: anInvoiceDetail({ balancePaise: 1_349_950, creditedPaise: 150_050 }),
    credit: {
      applied: [
        { invoiceId: INVOICE_ID, number: 'INV-2026-000001', paymentId: 'p', amountPaise: 150_050 },
      ],
      balancePaise: 0,
      sweptPaise: 0,
    },
  };
  const send = () => screen.getByRole('button', { name: 'Issue credit note' });

  it('says what it will do, sends paise, and lands on the invoice with the result', async () => {
    const { posts, user } = await open(
      [reply(), { body: { invoice: issued.invoice } }],
      { [`POST ${PATH}/credit-notes`]: { status: 201, body: issued } },
      '/credit-note',
    );
    await user.type(screen.getByLabelText('Amount to take off'), '1,500.50');
    expect(
      screen.getByText('Takes ₹1,500.50 off INV-2026-000001, leaving ₹13,499.50 owed.'),
    ).toBeVisible();
    await user.type(screen.getByLabelText('Reason'), 'No water for a day');
    await user.dblClick(send());
    expect(
      await screen.findByText(/^Issued credit note CN-2026-000001 of ₹1,500.50/),
    ).toBeVisible();
    expect(posts().map((r) => r.body)).toEqual([
      { amountPaise: 150_050, reason: 'No water for a day', requestId: expect.any(String) },
    ]);
    expect(detail('Still owed')).toHaveTextContent('₹13,499.50');
  });

  it('refuses more than can be credited without asking the server', async () => {
    const { posts, user } = await open(reply({ creditablePaise: 100_000 }), {}, '/credit-note');
    await user.type(screen.getByLabelText('Amount to take off'), '1000.01');
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(send());
    expect(
      await screen.findByText('At most ₹1,000 can be credited on this invoice.'),
    ).toBeVisible();
    expect(posts()).toEqual([]);
  });

  it('after no answer the details are locked, and the same note is sent again', async () => {
    const { posts, user } = await open(
      [reply(), reply(), { body: { invoice: issued.invoice } }],
      {
        [`POST ${PATH}/credit-notes`]: [
          { networkError: true },
          { status: 200, body: { ...issued, credit: null } }, // it had been saved
        ],
      },
      '/credit-note',
    );
    await user.type(screen.getByLabelText('Amount to take off'), '1500.50');
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(send());
    expect(await screen.findByText("We couldn't tell if that was saved.")).toBeVisible();
    expect(screen.getByLabelText('Amount to take off')).toBeDisabled();
    expect(screen.getByLabelText('Reason')).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Look at the invoice' })).toHaveAttribute(
      'href',
      `/invoices/${INVOICE_ID}`,
    );

    await user.click(screen.getByRole('button', { name: 'Send it again' }));
    await screen.findByText(/^Issued credit note CN-2026-000001/);
    const [first, second] = posts().map((r) => r.body);
    expect(second).toEqual(first);
  });

  it("the Owner says it isn't there: a new note, with a new id", async () => {
    const { posts, user } = await open(
      reply(),
      { [`POST ${PATH}/credit-notes`]: [{ networkError: true }, { status: 201, body: issued }] },
      '/credit-note',
    );
    await user.type(screen.getByLabelText('Amount to take off'), '1500.50');
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(send());
    await user.click(await screen.findByRole('button', { name: /^It isn't there/ }));
    expect(screen.getByLabelText('Reason')).toBeEnabled();
    await user.click(send());
    await screen.findByText(/^Issued credit note/);
    const [first, second] = posts().map((r) => r.body as { requestId: string });
    expect(second?.requestId).not.toBe(first?.requestId);
  });

  it('a wrong amount lands under its field', async () => {
    const { user } = await open(
      reply(),
      {
        [`POST ${PATH}/credit-notes`]: {
          status: 400,
          body: { error: { message: 'Bad', details: [{ path: ['amountPaise'], message: 'Cap' }] } },
        },
      },
      '/credit-note',
    );
    await user.type(screen.getByLabelText('Amount to take off'), '1');
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.click(send());
    expect(await screen.findByText('Cap')).toBeVisible();
    expect(send()).toBeEnabled();
  });

  it("isn't offered on an invoice that can't take one", async () => {
    await open(reply({ allowedActions: [] }), {}, '/credit-note');
    expect(screen.getByText(/isn't possible for this invoice/)).toBeVisible();
  });
});

it('a list left before a write is read again, never shown as it was', async () => {
  const VOID = anInvoiceDetail({ status: 'VOID', balancePaise: 0, allowedActions: [] });
  const empty = { body: { items: [], nextCursor: null } };
  let answerList = () => {};
  const { user } = await open([reply(), reply(), { body: { invoice: VOID } }], {
    [`POST ${PATH}/void`]: { body: { invoice: VOID, warnings: [] } },
    'GET /api/v1/buildings': empty,
    'GET /api/v1/invoices': vi
      .fn()
      .mockResolvedValueOnce({ body: { items: [anInvoice()], nextCursor: null } })
      .mockImplementation(() => new Promise((resolve) => (answerList = () => resolve(empty)))),
  });
  const toList = () =>
    user.click(within(screen.getByRole('main')).getByRole('link', { name: 'Invoices' }));
  await toList();
  await user.click(await screen.findByRole('link', { name: 'INV-2026-000001' }));
  await user.click(await screen.findByRole('button', { name: 'Void' }));
  await user.type(screen.getByLabelText('Reason'), 'x');
  await user.click(screen.getByRole('button', { name: 'Void invoice' }));
  await screen.findByText('Voided INV-2026-000001. Nothing is owed on it.');
  expectNotice('Voided INV-2026-000001. Nothing is owed on it.');
  await user.keyboard('{Escape}');

  await toList();
  expect(await screen.findByText('Loading invoices…')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'INV-2026-000001' })).not.toBeInTheDocument();
  answerList();
  expect(await screen.findByText(/^No invoices yet/)).toBeVisible();
});
