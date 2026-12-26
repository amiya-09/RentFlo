import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { aLeaseDetail, anInvoiceDetail, aPayment, INVOICE_ID, TENANT_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/invoices/${INVOICE_ID}`;
const recorded = (created = true): Reply => ({
  status: created ? 201 : 200,
  body: {
    payment: aPayment({ amountPaise: 500_050 }),
    invoice: anInvoiceDetail({ balancePaise: 999_950 }),
    created,
    credit: created ? { createdPaise: 0, applied: [], balancePaise: 0, sweptPaise: 0 } : null,
  },
});
const USED: Reply = {
  status: 400,
  body: {
    error: {
      message: 'Bad',
      details: [{ path: ['requestId'], message: 'Already used to record a different payment.' }],
    },
  },
};
const button = () => screen.getByRole('button', { name: 'Record payment' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T20:00:00Z') }); // the 26th in India
});
afterEach(() => {
  vi.useRealTimers();
});

// One fake server for a whole test, so the form can be opened more than once.
function server(replies: Reply | Reply[], invoice = anInvoiceDetail()) {
  const api = mockApi({
    [`GET ${PATH}`]: { body: { invoice } },
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    [`POST ${PATH}/payments`]: replies,
  });
  const bodies = () =>
    api.requests.filter((r) => r.method === 'POST').map((r) => r.body as { requestId: string });
  return { bodies };
}
async function openForm() {
  const view = renderWithApp(<App />, { route: `/invoices/${INVOICE_ID}/payment` });
  await screen.findByLabelText('Amount received');
  return view;
}

describe('Record a payment', () => {
  it('sends paise, the day in the Owner`s time zone and a request id, and says what it did', async () => {
    const { bodies } = server(recorded());
    const { user } = await openForm();
    expect(screen.getByLabelText('Amount received')).toHaveValue(''); // never filled in for them
    expect(screen.getByLabelText('Who paid')).toHaveValue(TENANT_ID); // the only one it can be
    await user.type(screen.getByLabelText('Amount received'), '5,000.50');
    expect(screen.getByText('Leaves ₹9,999.50 owed on INV-2026-000001.')).toBeVisible();
    await user.selectOptions(screen.getByLabelText('How it was paid'), 'Bank transfer');
    await user.type(screen.getByLabelText('Reference'), ' UTR123 ');
    await user.click(button());
    expect(await screen.findByText(/^Recorded ₹5,000.50 from Priya Sharma/)).toBeVisible();
    expect(bodies()).toEqual([
      {
        amountPaise: 500_050,
        method: 'BANK_TRANSFER',
        payerTenantId: TENANT_ID,
        paidOn: '2026-12-26',
        reference: 'UTR123',
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
  });

  it('"All of it" fills in what the invoice can still take, to the paisa', async () => {
    server(recorded(), anInvoiceDetail({ availablePaise: 1_234_567, pendingPaise: 265_433 }));
    const { user } = await openForm();
    await user.click(screen.getByRole('button', { name: 'All of it: ₹12,345.67' }));
    expect(screen.getByLabelText('Amount received')).toHaveValue('12345.67');
  });

  it('two tenants: the Owner says which one paid; a day to come is refused', async () => {
    const [priya] = aLeaseDetail().tenants;
    const members = [priya!, { id: 't2', name: 'Ravi Kumar', role: 'CO_TENANT' as const }];
    const { bodies } = server(recorded(), anInvoiceDetail({ members }));
    const { user } = await openForm();
    await user.type(screen.getByLabelText('Amount received'), '1');
    fireEvent.change(screen.getByLabelText('Day it arrived'), { target: { value: '2026-12-27' } });
    await user.click(button());
    expect(await screen.findByText('Choose who paid.')).toBeVisible();
    await user.clear(screen.getByLabelText('Amount received'));
    await user.type(screen.getByLabelText('Amount received'), '0');
    expect(await screen.findByText('Enter an amount above ₹0.')).toBeVisible();
    expect(fieldOf('Day it arrived')).toHaveTextContent("That day hasn't come yet.");
    expect(bodies()).toEqual([]);
  });

  it("the server's messages land under their fields", async () => {
    server({
      status: 400,
      body: { error: { message: 'Bad', details: [{ path: ['paidOn'], message: 'Too early' }] } },
    });
    const { user } = await openForm();
    await user.type(screen.getByLabelText('Amount received'), '1');
    await user.click(button());
    expect(await screen.findByText('Too early')).toBeVisible();
    expect(fieldOf('Day it arrived')).toHaveTextContent('Too early');
    expect(button()).toBeEnabled(); // corrected, it can be sent
  });
});

describe('a payment is recorded once', () => {
  async function fillIn(user: Awaited<ReturnType<typeof openForm>>['user']) {
    await user.type(screen.getByLabelText('Amount received'), '5000.50');
  }

  it('a double click sends one request', async () => {
    const { bodies } = server(recorded());
    const { user } = await openForm();
    await fillIn(user);
    await user.dblClick(button());
    await screen.findByText(/^Recorded/);
    expect(bodies()).toHaveLength(1);
  });

  it('no answer: nothing is sent again by itself, and the next press sends the same id', async () => {
    const { bodies } = server([{ networkError: true }, recorded(false)]);
    const { user } = await openForm();
    await fillIn(user);
    await user.click(button());
    expect(await screen.findByText(/can't be recorded twice/)).toBeVisible();
    expect(bodies()).toHaveLength(1);
    await user.click(button());
    expect(await screen.findByText(/nothing was recorded twice/)).toBeVisible();
    const [first, second] = bodies();
    expect(second).toEqual(first);
  });

  it('no answer, then the form closed and opened again: still the same id', async () => {
    const { bodies } = server([{ status: 500, body: {} }, recorded(false)]);
    const first = await openForm();
    await fillIn(first.user);
    await first.user.click(button());
    await screen.findByText(/can't be recorded twice/);
    first.unmount(); // a reload does the same: the id is in the tab's sessionStorage

    const { user } = await openForm();
    await fillIn(user);
    await user.click(button());
    await screen.findByText(/nothing was recorded twice/);
    const [before, after] = bodies();
    expect(after?.requestId).toBe(before?.requestId);
  });

  it('after a success the next payment has a new id', async () => {
    const { bodies } = server([recorded(), recorded()]);
    const first = await openForm();
    await fillIn(first.user);
    await first.user.click(button());
    await screen.findByText(/^Recorded/);
    first.unmount();

    const { user } = await openForm();
    await fillIn(user);
    await user.click(button());
    await screen.findByText(/^Recorded/);
    const [before, after] = bodies();
    expect(after?.requestId).not.toBe(before?.requestId);
  });

  it('after a refusal the corrected one keeps the id: nothing was recorded under it', async () => {
    const { bodies } = server([refusal(409, 'INVALID_STATUS', 'Not now.'), recorded()]);
    const { user } = await openForm();
    await fillIn(user);
    await user.click(button());
    expect(await screen.findByText('Not now.')).toBeVisible();
    await user.click(button());
    await screen.findByText(/^Recorded/);
    const [before, after] = bodies();
    expect(after?.requestId).toBe(before?.requestId);
  });

  it('the lost one was recorded and this one is different: stops, and points to the invoice', async () => {
    const { bodies } = server([USED, recorded()]);
    const first = await openForm();
    await fillIn(first.user);
    await first.user.click(button());
    expect(await screen.findByText('Already used to record a different payment.')).toBeVisible();
    expect(screen.getByText(/An earlier try was saved after all/)).toBeVisible();
    expect(button()).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Look at the invoice' })).toBeVisible();
    first.unmount();

    // Having looked, the Owner opens the form for another payment: a new id.
    const { user } = await openForm();
    await fillIn(user);
    await user.click(button());
    await screen.findByText(/^Recorded/);
    const [before, after] = bodies();
    expect(after?.requestId).not.toBe(before?.requestId);
  });
});
