import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { DepositDetail } from '@/api/deposits';
import {
  aDeposit,
  aDepositEntry,
  aDepositListItem,
  aLeaseDetail,
  aPayment,
  aRazorpayRefund,
  aRefundEntry,
  aSettlementRow,
  DEPOSIT_ID,
  INVOICE_ID,
  LEASE_ID,
} from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const PATH = `/api/v1/deposits/${DEPOSIT_ID}`;
const reply = (deposit: DepositDetail, more = {}): Reply => ({ body: { deposit, ...more } });

// ₹10,000 of rent owed out of ₹30,000.
const OWING = aDeposit({
  settlement: {
    unpaid: [aSettlementRow()],
    unpaidPaise: 1_000_000,
    refundDuePaise: 2_000_000,
    shortfallPaise: 0,
  },
  allowedActions: ['DEDUCT', 'REFUND'],
});
const EMPTY = aDeposit({
  balancePaise: 0,
  settlement: { unpaid: [], unpaidPaise: 0, refundDuePaise: 0, shortfallPaise: 0 },
  allowedActions: ['SETTLE'],
});
const deducted = (created = true): Reply =>
  reply(aDeposit({ balancePaise: 2_000_000 }), {
    payment: aPayment({ method: 'DEPOSIT_ADJUSTMENT', amountPaise: 1_000_000 }),
    created,
  });

async function open(deposit: Reply | Reply[], routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [`GET ${PATH}`]: deposit, ...routes });
  const view = renderWithApp(<App />, { route: `/deposits/${DEPOSIT_ID}` });
  await screen.findByRole('heading', { name: /^Deposit of 101/ });
  const bodies = () => api.requests.filter((r) => r.method === 'POST').map((r) => r.body);
  return { ...view, api, bodies };
}
const dialog = () => screen.getByRole('dialog');
const press = (name: string) => within(dialog()).getByRole('button', { name });
// The button, not the × in the corner, which has the same name.
const closeButton = () => within(dialog()).getAllByRole('button', { name: 'Close' })[0]!;

describe('Deposits list', () => {
  it('each view asks for its own status; a row links to its deposit', async () => {
    const api = mockApi({
      'GET /api/v1/deposits': { body: { items: [aDepositListItem()], nextCursor: null } },
    });
    const { user } = renderWithApp(<App />, { route: '/deposits' });
    const link = await screen.findByRole('link', { name: '101, Sunrise Apartments' });
    expect(link).toHaveAttribute('href', `/deposits/${DEPOSIT_ID}`);
    expect(link.closest('tr')).toHaveTextContent('Priya Sharma');
    expect(link.closest('tr')).toHaveTextContent('20 Dec 2026');
    expect(api.requests.at(-1)?.query).not.toHaveProperty('status');
    await user.click(screen.getByRole('link', { name: 'Being settled' }));
    await screen.findByRole('link', { name: '101, Sunrise Apartments' });
    expect(api.requests.at(-1)?.query).toMatchObject({ status: 'IN_SETTLEMENT' });
  });
});

describe('Deposit page', () => {
  it('shows the settlement and the statement in the order it was recorded', async () => {
    const late = aDepositEntry({ id: 'd9', occurredOn: '2025-12-30', balanceAfterPaise: 1 });
    await open(reply({ ...OWING, statement: [aDepositEntry(), late] }));
    expect(screen.getByText('INV-2026-000001').closest('tr')).toHaveTextContent('₹10,000');
    const days = screen.getAllByText(/^(1 Jan 2026|30 Dec 2025)$/).map((cell) => cell.textContent);
    expect(days).toEqual(['1 Jan 2026', '30 Dec 2025']);
    expect(
      screen.getByText("Before it can be settled: deduct what's still owed and refund ₹20,000."),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Settle the deposit' })).toBeNull();
  });

  it('a lease still running: no settlement, no buttons', async () => {
    await open(reply(aDeposit({ status: 'HELD', settlement: null, allowedActions: [] })));
    expect(screen.queryByText('Settlement')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Settle|Deduct/ })).toBeNull();
  });

  it('an unknown deposit says so', async () => {
    mockApi({ [`GET ${PATH}`]: refusal(404, 'NOT_FOUND') });
    renderWithApp(<App />, { route: `/deposits/${DEPOSIT_ID}` });
    expect(await screen.findByRole('link', { name: /Deposits/ })).toBeVisible();
  });
});

describe('Deduct', () => {
  const POST = `POST ${PATH}/deductions`;

  it('starts as the proposal, sends paise with a request id, and stays to say what it did', async () => {
    const { user, bodies } = await open(reply(OWING), { [POST]: deducted() });
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    expect(within(dialog()).getByLabelText('Amount to deduct')).toHaveValue('10000');
    await user.dblClick(press('Deduct')); // a double click deducts once
    expect(
      await within(dialog()).findByText(
        'Deducted ₹10,000 for INV-2026-000001. ₹20,000 is left in the deposit.',
      ),
    ).toBeVisible();
    expect(bodies()).toEqual([
      {
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        invoiceId: INVOICE_ID,
        amountPaise: 1_000_000,
      },
    ]);
  });

  it("refuses more than is owed; the server's refusal lands under the field", async () => {
    const { user, bodies } = await open(reply(OWING), {
      [POST]: {
        status: 400,
        body: {
          error: {
            message: 'Bad',
            details: [{ path: ['amountPaise'], message: 'The deposit has ₹50 left.' }],
          },
        },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    const amount = within(dialog()).getByLabelText('Amount to deduct');
    await user.clear(amount);
    await user.type(amount, '10000.01');
    await user.click(press('Deduct'));
    expect(
      await screen.findByText('At most ₹10,000 can be deducted for this invoice.'),
    ).toBeVisible();
    expect(bodies()).toEqual([]);
    await user.clear(amount);
    await user.type(amount, '60');
    await user.click(press('Deduct'));
    expect(await screen.findByText('The deposit has ₹50 left.')).toBeVisible();
  });

  it('a lost answer: pressing again sends the same one, though the deposit now shows it', async () => {
    // It did go through, so the deposit read again has nothing left to deduct.
    const { user, bodies } = await open([reply(OWING), reply(EMPTY), reply(EMPTY)], {
      [POST]: [{ networkError: true }, deducted(false)],
    });
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    await user.click(press('Deduct'));
    expect(await screen.findByText(/same deduction can't be made twice/)).toBeVisible();
    expect(await screen.findByText('Settle the deposit')).toBeInTheDocument();
    expect(bodies()).toHaveLength(1);
    await user.click(press('Deduct'));
    expect(await screen.findByText(/nothing was deducted twice/)).toBeVisible();
    const [first, second] = bodies();
    expect(second).toEqual(first);
  });

  it('the next deduction for the same invoice has a new id', async () => {
    const more = reply(OWING, { payment: aPayment(), created: true }); // still something owed
    const { user, bodies } = await open(reply(OWING), { [POST]: more });
    for (let i = 0; i < 2; i++) {
      await user.click(await screen.findByRole('button', { name: 'Deduct' }));
      await user.click(press('Deduct'));
      await within(dialog()).findByText(/^Deducted/);
      await user.click(closeButton());
    }
    const [first, second] = bodies() as { requestId: string }[];
    expect(second?.requestId).not.toBe(first?.requestId);
  });

  it('starts as what the deposit can pay, not all that is owed; its answer is the page', async () => {
    const short = aDeposit({
      balancePaise: 400_050,
      settlement: {
        unpaid: [aSettlementRow({ proposedPaise: 400_050 })],
        unpaidPaise: 1_000_000,
        refundDuePaise: 0,
        shortfallPaise: 599_950,
      },
      allowedActions: ['DEDUCT'],
    });
    const { user, api } = await open(reply(short), { [POST]: deducted() });
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    expect(within(dialog()).getByLabelText('Amount to deduct')).toHaveValue('4000.50');
    await user.click(press('Deduct'));
    await screen.findByText(/^Deducted/);
    expect(screen.getByText('Held now').nextElementSibling).toHaveTextContent('₹20,000');
    expect(api.requests.filter((r) => r.method === 'GET' && r.path === PATH)).toHaveLength(1);
  });

  it('a lost answer: closed and opened again it keeps its id; another invoice has its own', async () => {
    const two = aDeposit({
      settlement: {
        unpaid: [aSettlementRow(), aSettlementRow({ invoiceId: 'i2', number: 'INV-2' })],
        unpaidPaise: 2_000_000,
        refundDuePaise: 1_000_000,
        shortfallPaise: 0,
      },
      allowedActions: ['DEDUCT', 'REFUND'],
    });
    const { user, bodies } = await open(reply(two), { [POST]: { networkError: true } });
    for (const row of [0, 0, 1]) {
      await user.click(screen.getAllByRole('button', { name: 'Deduct' })[row]!);
      await user.click(press('Deduct'));
      await screen.findByText(/same deduction can't be made twice/);
      await user.click(press('Cancel'));
    }
    const [first, again, other] = bodies() as { requestId: string }[];
    expect(again).toEqual(first);
    expect(other?.requestId).not.toBe(first?.requestId);
  });

  it('used by an earlier try with another amount: stops, and the next one has a new id', async () => {
    const used: Reply = {
      status: 400,
      body: {
        error: { message: 'Bad', details: [{ path: ['requestId'], message: 'Already used.' }] },
      },
    };
    const { user, bodies } = await open(reply(OWING), { [POST]: [used, deducted()] });
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    await user.click(press('Deduct'));
    expect(await screen.findByText(/An earlier try went through after all/)).toBeVisible();
    expect(press('Deduct')).toBeDisabled();
    await user.click(closeButton());
    await user.click(screen.getByRole('button', { name: 'Deduct' }));
    await user.click(press('Deduct'));
    await screen.findByText(/^Deducted/);
    const [first, second] = bodies() as { requestId: string }[];
    expect(second?.requestId).not.toBe(first?.requestId);
  });
});

describe('Settle', () => {
  it('asks first, says what stays owed, and shows the warning afterwards', async () => {
    const short = {
      ...EMPTY,
      settlement: {
        unpaid: [aSettlementRow({ proposedPaise: 0 })],
        unpaidPaise: 1_000_000,
        refundDuePaise: 0,
        shortfallPaise: 1_000_000,
      },
    };
    const settled = aDeposit({
      status: 'SETTLED',
      settlement: null,
      outcome: 'FORFEITED',
      allowedActions: [],
    });
    const { user, bodies } = await open([reply(short), reply(settled)], {
      [`POST ${PATH}/settle`]: reply(settled, {
        warnings: [{ code: 'UNPAID_INVOICES', message: 'The tenants still owe ₹10,000.' }],
      }),
    });
    await user.click(screen.getByRole('button', { name: 'Settle the deposit' }));
    expect(within(dialog()).getByText(/^₹10,000 is still owed/)).toBeVisible();
    expect(bodies()).toEqual([]);
    await user.dblClick(press('Settle the deposit'));
    expect(
      await screen.findByText('Settled the deposit. All of it paid what they owed.'),
    ).toBeVisible();
    expect(screen.getByText('The tenants still owe ₹10,000.')).toBeVisible();
    expect(bodies()).toHaveLength(1);
  });

  it('refused while a refund is on its way: the reason, in the dialog', async () => {
    const { user } = await open(reply(EMPTY), {
      [`POST ${PATH}/settle`]: refusal(409, 'REFUND_IN_PROGRESS', "RFD-1 isn't finished yet."),
    });
    await user.click(screen.getByRole('button', { name: 'Settle the deposit' }));
    await user.click(press('Settle the deposit'));
    expect(await within(dialog()).findByText("RFD-1 isn't finished yet.")).toBeVisible();
  });
});

describe('Undo', () => {
  it('a refund paid by hand is undone as a refund', async () => {
    const entry = aRefundEntry();
    const { user, bodies } = await open(reply(aDeposit({ statement: [entry] })), {
      [`POST ${PATH}/refunds/${entry.id}/reverse`]: reply(aDeposit()),
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(dialog()).getByText(/₹10,000 is counted as held/)).toBeVisible();
    await user.type(within(dialog()).getByLabelText('Reason'), 'Never arrived');
    await user.click(press('Undo refund'));
    expect(
      await screen.findByText('Undid refund RFD-2026-000001. ₹30,000 is in the deposit.'),
    ).toBeVisible();
    expect(bodies()).toEqual([{ reason: 'Never arrived' }]);
  });

  it('a deduction is undone as the payment it made', async () => {
    const entry = aDepositEntry({
      type: 'DEDUCTION',
      amountPaise: -1_000_000,
      payment: { id: 'p7', method: 'DEPOSIT_ADJUSTMENT', status: 'SUCCEEDED', receiptNumber: null },
      allowedActions: ['REVERSE'],
    });
    const { user, api } = await open(reply(aDeposit({ statement: [entry] })), {
      'POST /api/v1/payments/p7/reverse': refusal(409, 'DEPOSIT_SETTLED', 'Too late.'),
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.type(within(dialog()).getByLabelText('Reason'), 'Wrong amount');
    await user.click(press('Undo deduction'));
    expect(await within(dialog()).findByText('Too late.')).toBeVisible();
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({ reason: 'Wrong amount' });
  });
});

describe('a refund through Razorpay on the statement', () => {
  const { id } = aRazorpayRefund();
  const withRefund = (state: 'REQUESTED' | 'PENDING' | 'PROCESSED' | 'FAILED') =>
    aDeposit({
      statement: [
        aRefundEntry({
          refundMethod: 'RAZORPAY',
          razorpay: {
            id,
            state,
            razorpayRefundId: null,
            failureReason: state === 'FAILED' ? 'Bank refused' : null,
            returnedAsCredit: false,
          },
          reversedById: state === 'FAILED' ? 'd3' : null,
          allowedActions: state === 'REQUESTED' || state === 'PENDING' ? ['CHECK'] : [],
        }),
      ],
    });

  it.each([
    ['REQUESTED', 'Requested', true],
    ['PENDING', 'Pending', true],
    ['PROCESSED', 'Processed', false],
    ['FAILED', 'Failed', false],
  ] as const)('%s: its badge, and Check only while it can change', async (state, badge, check) => {
    await open(reply(withRefund(state)));
    const row = screen.getByText(/^Refund RFD-2026-000001/).closest('tr')!;
    expect(within(row).getByText(badge)).toBeVisible();
    expect(within(row).queryByRole('button', { name: 'Check refund' }) !== null).toBe(check);
    expect(within(row).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('Check refund asks about this refund, and says what Razorpay said', async () => {
    const razorpayRefund = aRazorpayRefund();
    const { user } = await open([reply(withRefund('PENDING')), reply(withRefund('PROCESSED'))], {
      [`POST /api/v1/razorpay-refunds/${id}/check`]: {
        body: { kind: 'DEPOSIT', razorpayRefund, problem: null },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Check refund' }));
    expect(
      await within(dialog()).findByText(/^Refund RFD-2026-000001 of ₹10,000 is processed\./),
    ).toBeVisible();
  });

  it('Razorpay busy: try again later, and the refund still says pending', async () => {
    const { user } = await open(reply(withRefund('PENDING')), {
      [`POST /api/v1/razorpay-refunds/${id}/check`]: {
        ...refusal(503, 'GATEWAY_BUSY', 'Too many requests.'),
        headers: { 'Retry-After': '30' },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Check refund' }));
    expect(await within(dialog()).findByText('Try again later')).toBeVisible();
    expect(press(within(dialog()).getByText(/^Try again in/).textContent!)).toBeDisabled();
    expect(screen.queryByText(/failed/i)).toBeNull();
    expect(screen.getByText('Pending')).toBeInTheDocument();
  });
});

it('the lease page leads to the deposit while it is being settled', async () => {
  mockApi({
    [`GET /api/v1/leases/${LEASE_ID}`]: {
      body: {
        lease: aLeaseDetail({
          status: 'ENDED',
          deposit: {
            id: DEPOSIT_ID,
            status: 'IN_SETTLEMENT',
            balancePaise: 3_000_000,
            requiredPaise: 3_000_000,
            invoiceId: null,
          },
          allowedActions: ['REFUND_CREDIT'],
        }),
      },
    },
  });
  renderWithApp(<App />, { route: `/leases/${LEASE_ID}` });
  expect(await screen.findByRole('link', { name: 'Settle the deposit' })).toHaveAttribute(
    'href',
    `/deposits/${DEPOSIT_ID}`,
  );
  expect(screen.getByRole('link', { name: 'Refund credit' })).toHaveAttribute(
    'href',
    `/leases/${LEASE_ID}/credit/refund`,
  );
});
