import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import type { LeaseDetail } from '@/api/leases';
import {
  aCreditEntry,
  aDeposit,
  aLeaseDetail,
  aPayment,
  aRazorpayRefund,
  DEPOSIT_ID,
  LEASE_ID,
  TENANT_ID,
} from '@/test/fixtures';
import { mockApi, type RecordedRequest, type Reply, type ReplyFn } from '@/test/mockApi';
import { fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';

const PATH = `/api/v1/deposits/${DEPOSIT_ID}`;
const OLDER = '0190b5a0-0000-7000-8000-00000000c000';
const online = (id: string, refundablePaise: number, payer = TENANT_ID) =>
  aPayment({
    id,
    method: 'RAZORPAY',
    amountPaise: 1_000_000,
    refundablePaise,
    payer: { id: payer, name: payer === TENANT_ID ? 'Priya Sharma' : 'Someone else' },
  });
const page = (...items: unknown[]): Reply => ({ body: { items, nextCursor: null } });
const byHand = (created = true): Reply => ({
  status: created ? 201 : 200,
  body: { deposit: aDeposit(), refundId: 'd2', created, razorpayRefund: null, warnings: [] },
});
const through = (
  state: 'REQUESTED' | 'PENDING' | 'PROCESSED' | 'FAILED',
  warning?: string,
): Reply => ({
  status: 201,
  body: {
    deposit: aDeposit(),
    refundId: 'd2',
    created: true,
    razorpayRefund: aRazorpayRefund({
      state,
      failureReason: state === 'FAILED' ? 'Not enough balance' : null,
    }),
    warnings: warning === undefined ? [] : [{ code: warning, message: `${warning} says why.` }],
  },
});
const USED: Reply = {
  status: 400,
  body: { error: { message: 'Bad', details: [{ path: ['requestId'], message: 'Already used.' }] } },
};
const NOTHING_LEFT = aDeposit({
  balancePaise: 0,
  settlement: { unpaid: [], unpaidPaise: 0, refundDuePaise: 0, shortfallPaise: 0 },
  allowedActions: ['SETTLE'],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T20:00:00Z') }); // the 26th in India
});
afterEach(() => {
  vi.useRealTimers();
});

type Payments = Record<string, Reply>;
const ofLease =
  (payments: () => Payments): ReplyFn =>
  ({ query }: RecordedRequest) =>
    payments()[query.leaseId ?? ''] ?? page();

interface Server {
  deposit?: Reply | Reply[];
  payments?: () => Payments; // by lease, as they are when asked
  lease?: Partial<LeaseDetail>;
}
function server(
  replies: Reply | Reply[],
  { deposit = { body: { deposit: aDeposit() } }, payments = () => ({}), lease = {} }: Server = {},
) {
  const api = mockApi({
    [`GET ${PATH}`]: deposit,
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    'GET /api/v1/payments': ofLease(payments),
    [`GET /api/v1/leases/${LEASE_ID}`]: { body: { lease: aLeaseDetail(lease) } },
    [`GET /api/v1/leases/${OLDER}`]: { body: { lease: aLeaseDetail({ id: OLDER }) } },
    [`POST ${PATH}/refunds`]: replies,
  });
  const bodies = () =>
    api.requests.filter((r) => r.method === 'POST').map((r) => r.body as { requestId: string });
  return { api, bodies };
}
async function openForm() {
  const view = renderWithApp(<App />, { route: `/deposits/${DEPOSIT_ID}/refund` });
  await screen.findByLabelText('Amount');
  return view;
}
type User = Awaited<ReturnType<typeof openForm>>['user'];
const record = () => screen.getByRole('button', { name: 'Record the refund' });
const send = () => screen.getByRole('button', { name: 'Refund through Razorpay' });

async function fillByHand(user: User) {
  await user.type(screen.getByLabelText('Amount'), '10,000.50');
  await user.type(screen.getByLabelText('UTR or reference'), 'UTR1');
}
async function fillOnline(user: User, amount = '1000') {
  await user.selectOptions(screen.getByLabelText('How the money goes back'), 'RAZORPAY');
  await user.selectOptions(screen.getByLabelText('Back through which payment'), 'p1');
  await user.type(screen.getByLabelText('Amount'), amount);
}
const ONLINE = { payments: () => ({ [LEASE_ID]: page(online('p1', 400_000)) }) };

describe('a refund the Owner paid', () => {
  it('sends paise, the day in their time zone, who and the UTR; then the deposit says so', async () => {
    const { bodies } = server(byHand());
    const { user } = await openForm();
    expect(screen.getByLabelText('Amount')).toHaveValue(''); // never filled in for them
    expect(screen.getByText(/only records money you have already sent/)).toBeVisible();
    await fillByHand(user);
    await user.click(record());
    expect(
      await screen.findByText('Recorded the refund of ₹10,000.50 to Priya Sharma by UPI.'),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: /^Deposit of 101/ })).toBeVisible();
    expect(bodies()).toEqual([
      {
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        amountPaise: 1_000_050,
        method: 'UPI',
        payeeTenantId: TENANT_ID,
        paidOn: '2026-12-26',
        reference: 'UTR1',
      },
    ]);
  });

  it("the server's messages land under their fields, and it can be corrected with the same id", async () => {
    const early: Reply = {
      status: 400,
      body: {
        error: { message: 'Bad', details: [{ path: ['paidOn'], message: 'Before the move-out.' }] },
      },
    };
    const { bodies } = server([early, byHand()]);
    const { user } = await openForm();
    await fillByHand(user);
    await user.click(record());
    await screen.findByText('Before the move-out.');
    expect(fieldOf('Day you paid it')).toHaveTextContent('Before the move-out.');
    await user.click(record());
    await screen.findByText(/^Recorded/);
    const [first, second] = bodies();
    expect(second?.requestId).toBe(first?.requestId);
  });

  it("keeps what's still owed: only the rest can be refunded", async () => {
    const owing = aDeposit({
      settlement: {
        unpaid: [],
        unpaidPaise: 1_000_000,
        refundDuePaise: 2_000_000,
        shortfallPaise: 0,
      },
    });
    server(byHand(), { deposit: { body: { deposit: owing } } });
    await openForm();
    expect(screen.getByText(/^₹20,000 is to be refunded, keeping ₹10,000/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'The most: ₹20,000' })).toBeVisible();
  });

  it('nothing to refund: no form', async () => {
    server(byHand(), { deposit: { body: { deposit: NOTHING_LEFT } } });
    renderWithApp(<App />, { route: `/deposits/${DEPOSIT_ID}/refund` });
    expect(await screen.findByText(/There's nothing to refund/)).toBeVisible();
    expect(screen.queryByLabelText('Amount')).toBeNull();
  });
});

describe('a refund happens once', () => {
  it.each([
    ['by hand', fillByHand, record, byHand()],
    ['through Razorpay', fillOnline, send, through('PROCESSED')],
  ] as const)('%s: a double click sends one request', async (_, fill, button, answer) => {
    const { bodies } = server(answer, ONLINE);
    const { user } = await openForm();
    await fill(user);
    await user.dblClick(button());
    await screen.findByRole('heading', { name: /^Deposit of 101/ });
    expect(bodies()).toHaveLength(1);
  });

  // The hard case. The refund did go through, so everything read again says there's nothing left
  // to refund, and the payment has nothing left to send back. The form must still let the Owner
  // press again: that's how they learn it worked.
  it.each([
    ['by hand', fillByHand, record],
    ['through Razorpay', fillOnline, send],
  ] as const)(
    '%s, a lost answer: never sent by itself; the next press is the same refund',
    async (_, fill, button) => {
      let lost = false;
      const { api, bodies } = server(
        [
          { networkError: true },
          {
            status: 200,
            body: {
              deposit: NOTHING_LEFT,
              refundId: 'd2',
              created: false,
              razorpayRefund: button === send ? aRazorpayRefund({ state: 'PENDING' }) : null,
              warnings: [],
            },
          },
        ],
        {
          deposit: [
            { body: { deposit: aDeposit() } },
            ...Array.from({ length: 4 }, () => ({ body: { deposit: NOTHING_LEFT } })),
          ],
          payments: () => ({ [LEASE_ID]: page(online('p1', lost ? 0 : 400_000)) }),
        },
      );
      const { user } = await openForm();
      await fill(user);
      lost = true;
      await user.click(button());
      expect(await screen.findByText(/same refund can't be sent or recorded twice/)).toBeVisible();
      await waitFor(() =>
        expect(api.requests.filter((r) => r.method === 'GET' && r.path === PATH)).toHaveLength(2),
      );
      await screen.findByText(/^₹0 is to be refunded/);
      expect(bodies()).toHaveLength(1);
      await user.click(button());
      expect(await screen.findByText(/nothing was sent or recorded twice/)).toBeVisible();
      const [first, second] = bodies();
      expect(second).toEqual(first);
    },
  );

  it('a lost answer, then the form opened again: still the same id', async () => {
    const { bodies } = server([{ status: 500, body: {} }, byHand(false)]);
    const first = await openForm();
    await fillByHand(first.user);
    await first.user.click(record());
    await screen.findByText(/can't be sent or recorded twice/);
    first.unmount();
    const { user } = await openForm();
    await fillByHand(user);
    await user.click(record());
    await screen.findByText(/nothing was sent or recorded twice/);
    const [before, after] = bodies();
    expect(after?.requestId).toBe(before?.requestId);
  });

  it.each([
    ['recorded', byHand(), /^Recorded/],
    ['used by an earlier, different one', USED, /An earlier try went through after all/],
  ] as const)('%s: the next refund has a new id', async (_, answer, text) => {
    const { bodies } = server([answer, byHand()]);
    const first = await openForm();
    await fillByHand(first.user);
    await first.user.click(record());
    await screen.findByText(text);
    if (answer === USED) {
      expect(record()).toBeDisabled();
      expect(screen.getByRole('link', { name: 'Look at the statement' })).toBeVisible();
    }
    first.unmount();
    const { user } = await openForm();
    await fillByHand(user);
    await user.click(record());
    await screen.findByText(/^Recorded/);
    const [before, after] = bodies();
    expect(after?.requestId).not.toBe(before?.requestId);
  });
});

describe('a refund through Razorpay', () => {
  it('sends only the payment and the amount, capped at what the payment has left', async () => {
    const { bodies } = server(through('PENDING'), ONLINE);
    const { user } = await openForm();
    await fillOnline(user, '4000.01');
    expect(screen.queryByLabelText('UTR or reference')).toBeNull();
    await user.click(send());
    expect(
      await screen.findByText('At most ₹4,000 can still go back through this payment.'),
    ).toBeVisible();
    expect(bodies()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'The most: ₹4,000' }));
    await user.click(send());
    expect(await screen.findByText(/is pending\. Razorpay is sending it/)).toBeVisible();
    expect(bodies()).toEqual([
      {
        requestId: expect.any(String),
        amountPaise: 400_000,
        method: 'RAZORPAY',
        sourcePaymentId: 'p1',
      },
    ]);
  });

  it('offers payments of the leases it renews too, but only by people still on this one', async () => {
    const { api } = server(through('PENDING'), {
      lease: {
        previousLease: {
          id: OLDER,
          status: 'ENDED' as const,
          startDate: '2025-01-01',
          moveOutDate: '2025-12-31',
          endReason: 'RENEWED' as const,
        },
      },
      payments: () => ({
        [LEASE_ID]: page(online('p1', 400_000), online('p2', 0)),
        [OLDER]: page(online('p3', 100_000), online('p4', 100_000, 't9')),
      }),
    });
    const { user } = await openForm();
    await user.selectOptions(screen.getByLabelText('How the money goes back'), 'RAZORPAY');
    const values = within(screen.getByLabelText('Back through which payment'))
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value);
    expect(values).toEqual(['', 'p1', 'p3']);
    expect(api.requests.find((r) => r.path === '/api/v1/payments')?.query).toMatchObject({
      method: 'RAZORPAY',
      status: 'SUCCEEDED',
    });
  });

  it('no payment can carry it: says why, and the button is off', async () => {
    server(byHand());
    const { user } = await openForm();
    await user.selectOptions(screen.getByLabelText('How the money goes back'), 'RAZORPAY');
    expect(screen.getByText(/No online payment can carry it/)).toBeVisible();
    expect(send()).toBeDisabled();
  });

  it.each([
    ['RAZORPAY_BUSY', 'REQUESTED'],
    ['RAZORPAY_NO_ANSWER', 'REQUESTED'],
  ] as const)('%s: requested, with the reason, and never called failed', async (code, state) => {
    server(through(state, code), ONLINE);
    const { user } = await openForm();
    await fillOnline(user);
    await user.click(send());
    expect(await screen.findByText(/is requested\. Recorded here/)).toBeVisible();
    expect(screen.getByText(`${code} says why.`)).toBeVisible();
    expect(screen.queryByText(/failed|wasn't sent/i)).toBeNull();
  });

  it('refused by Razorpay: says it failed and where the money is; the next has a new id', async () => {
    const { bodies } = server(
      [through('FAILED', 'RAZORPAY_REFUSED'), through('PROCESSED')],
      ONLINE,
    );
    const first = await openForm();
    await fillOnline(first.user);
    await first.user.click(send());
    expect(
      await screen.findByText(/failed\. It wasn't sent: Not enough balance\. The money is back/),
    ).toBeVisible();
    first.unmount();
    const { user } = await openForm();
    await fillOnline(user);
    await user.click(send());
    await screen.findByText(/is processed/);
    const [before, after] = bodies();
    expect(after?.requestId).not.toBe(before?.requestId);
  });
});

describe("a lease's credit", () => {
  const LEASE = `/api/v1/leases/${LEASE_ID}`;
  const lease = aLeaseDetail({
    status: 'ENDED',
    creditBalancePaise: 500_000,
    allowedActions: ['REFUND_CREDIT'],
    previousLease: {
      id: OLDER,
      status: 'ENDED',
      startDate: '2025-01-01',
      moveOutDate: '2025-12-31',
      endReason: 'RENEWED',
    },
  });

  it('is refunded with the same form, through payments of this lease only', async () => {
    const api = mockApi({
      [`GET ${LEASE}`]: { body: { lease } },
      'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
      'GET /api/v1/payments': page(online('p1', 400_000)),
      [`GET ${LEASE}/credit`]: page(),
      [`POST ${LEASE}/credit/refunds`]: {
        status: 201,
        body: {
          lease,
          credit: { createdPaise: 0, applied: [], balancePaise: 0, sweptPaise: 0 },
          refundId: 'r1',
          created: true,
          razorpayRefund: null,
          warnings: [],
        },
      },
    });
    const { user } = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/credit/refund` });
    await screen.findByLabelText('Amount');
    expect(api.requests.filter((r) => r.path === '/api/v1/payments')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'The most: ₹5,000' }));
    await user.selectOptions(screen.getByLabelText('How the money goes back'), 'CASH');
    await user.click(record());
    expect(
      await screen.findByText('Recorded the refund of ₹5,000 to Priya Sharma by cash.'),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Credit' })).toBeVisible();
    expect(api.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
      amountPaise: 500_000,
      method: 'CASH',
    });
  });

  it('its statement: signed amounts, undo by hand, check through Razorpay', async () => {
    const payee = { id: TENANT_ID, name: 'Priya Sharma' };
    const manual = aCreditEntry({
      id: 'k2',
      type: 'REFUND',
      amountPaise: -200_000,
      balanceAfterPaise: 300_000,
      refund: { id: 'k2', number: 'RFD-2', method: 'UPI', reference: 'UTR2', payee },
      allowedActions: ['REVERSE'],
    });
    const sent = aCreditEntry({
      id: 'k3',
      type: 'REFUND',
      amountPaise: -100_000,
      balanceAfterPaise: 200_000,
      refund: {
        id: 'k3',
        number: 'RFD-3',
        method: 'RAZORPAY',
        reference: null,
        payee,
        razorpay: {
          id: 'z3',
          state: 'PENDING',
          razorpayRefundId: 'rfnd_3',
          failureReason: null,
          returnedAsCredit: false,
        },
      },
      allowedActions: ['CHECK'],
    });
    const api = mockApi({
      [`GET ${LEASE}`]: { body: { lease } },
      [`GET ${LEASE}/credit`]: page(sent, manual, aCreditEntry()),
      [`POST ${LEASE}/credit/refunds/k2/reverse`]: {
        body: {
          lease,
          credit: { createdPaise: 0, applied: [], balancePaise: 700_000, sweptPaise: 0 },
        },
      },
      'POST /api/v1/razorpay-refunds/z3/check': {
        body: {
          kind: 'CREDIT',
          razorpayRefund: aRazorpayRefund({ state: 'FAILED', number: 'RFD-3' }),
          problem: null,
        },
      },
    });
    const { user } = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/credit` });
    const row = (await screen.findByText('Refund RFD-2 to Priya Sharma, by UPI')).closest('tr')!;
    expect(row).toHaveTextContent('−₹2,000');
    expect(screen.getByText(/^Paid more than/).closest('tr')).toHaveTextContent('+₹5,000');
    await user.click(within(row).getByRole('button', { name: 'Undo' }));
    await user.type(screen.getByLabelText('Reason'), 'Wrong tenant');
    await user.click(screen.getByRole('button', { name: 'Undo refund' }));
    expect(
      await screen.findByText('Undid refund RFD-2. The lease now has ₹7,000 of credit.'),
    ).toBeVisible();
    await user.click(screen.getAllByRole('button', { name: 'Close' })[0]!); // not the ×
    await user.click(screen.getByRole('button', { name: 'Check refund' }));
    expect(await screen.findByText(/back in the lease's credit/)).toBeVisible();
    expect(api.requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual([
      `${LEASE}/credit/refunds/k2/reverse`,
      '/api/v1/razorpay-refunds/z3/check',
    ]);
  });
});
