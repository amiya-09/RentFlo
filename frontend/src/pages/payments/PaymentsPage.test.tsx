import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import App from '@/App';
import type { PaymentListItem } from '@/api/payments';
import { saveFile } from '@/lib/saveFile';
import {
  aCaptureProblem,
  anInvoiceDetail,
  aPayment,
  aPendingDepositPayment,
  aRazorpayRefund,
} from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

vi.mock('@/lib/saveFile', () => ({ saveFile: vi.fn() }));

type Routes = Parameters<typeof mockApi>[0];
const page = (...items: PaymentListItem[]): Reply => ({ body: { items, nextCursor: null } });

async function open(
  payments: Reply | Reply[],
  routes: Routes = {},
  route = '/payments?view=problems',
) {
  const api = mockApi({
    'GET /api/v1/payments': payments,
    'GET /api/v1/buildings': page(),
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    ...routes,
  });
  const view = renderWithApp(<App />, { route });
  await screen.findByRole('heading', { name: 'Payments' });
  const posts = () => api.requests.filter((r) => r.method === 'POST');
  const lists = () => api.requests.filter((r) => r.path === '/api/v1/payments').map((r) => r.query);
  return { api, posts, lists, ...view };
}
const click = async (user: Awaited<ReturnType<typeof open>>['user'], name: string) =>
  user.click(await screen.findByRole('button', { name }));
const dialog = () => screen.getByRole('dialog');

describe('Payments list', () => {
  it('starts with money received, leaving out what deposits and credit paid', async () => {
    const { lists } = await open(
      page(aPayment({ reference: 'UTR1', creditedPaise: 400_000 })),
      {},
      '/payments',
    );
    const row = (await screen.findByText('Priya Sharma')).closest('tr');
    expect(row).toHaveTextContent('4 Dec 2026');
    expect(row).toHaveTextContent('CashUTR1');
    expect(row).toHaveTextContent('₹4,000 of it became credit.');
    expect(lists()).toEqual([{ status: 'SUCCEEDED', internal: 'false' }]);
  });

  it('adds the filters, and ignores a last day before the first', async () => {
    const { lists } = await open(
      page(),
      {},
      '/payments?view=all&from=2026-12-10&to=2026-12-01&method=CASH',
    );
    expect(await screen.findByText('No payments match these filters.')).toBeVisible();
    expect(screen.getByText(/The last day is before the first/)).toBeVisible();
    expect(lists()).toEqual([{ from: '2026-12-10', method: 'CASH' }]);
  });

  it('downloads the receipt under its number', async () => {
    const { api, user } = await open(
      page(aPayment({ status: 'REVERSED', allowedActions: [] })),
      { [`GET /api/v1/payments/${aPayment().id}/receipt`]: { text: '%PDF' } },
      '/payments?view=all',
    );
    await click(user, 'Receipt (reversed)');
    await waitFor(() =>
      expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'RCT-2026-000001.pdf'),
    );
    const request = api.requests.at(-1);
    expect(request?.headers.accept).toContain('application/pdf');
  });

  it("says so when the receipt couldn't be fetched", async () => {
    const { user } = await open(
      page(aPayment()),
      { [`GET /api/v1/payments/${aPayment().id}/receipt`]: refusal(404, 'NOT_FOUND', 'No PDF') },
      '/payments',
    );
    await click(user, 'Receipt');
    expect(await screen.findByText("The receipt wasn't downloaded. No PDF")).toBeVisible();
  });
});

describe('Reverse', () => {
  it('needs a reason, and says what is owed again', async () => {
    const { posts, user } = await open(
      [page(aPayment()), page()],
      {
        [`POST /api/v1/payments/${aPayment().id}/reverse`]: {
          body: {
            payment: aPayment({ status: 'REVERSED' }),
            invoice: anInvoiceDetail(),
            credit: { applied: [], balancePaise: 0, sweptPaise: 0, changePaise: 0 },
          },
        },
      },
      '/payments',
    );
    await click(user, 'Reverse');
    await click(user, 'Reverse payment');
    expect(await screen.findByText('Say why.')).toBeVisible();
    await user.type(screen.getByLabelText('Reason'), 'Cheque bounced');
    await click(user, 'Reverse payment');
    // The row has left "Money received"; the answer stays.
    expect(await within(dialog()).findByText(/^Reversed the ₹15,000/)).toBeVisible();
    expect(await screen.findByText('No money received.')).toBeInTheDocument();
    expect(dialog()).toBeVisible();
    expect(posts().map((r) => r.body)).toEqual([{ reason: 'Cheque bounced' }]);
  });
});

describe('Check payment', () => {
  const PENDING = aPendingDepositPayment();
  const PATH = `POST /api/v1/payments/${PENDING.id}/check`;
  const answer = (outcome: string, payment = PENDING, releasableAt: string | null = null) => ({
    body: { outcome, releasableAt, payment, invoice: anInvoiceDetail() },
  });

  it.each([
    ['PAID', PENDING, null, /has arrived\.$/],
    [
      'NOT_PAID',
      aPendingDepositPayment({ failureReason: 'Card declined' }),
      null,
      /wasn't made.*Reason: Card declined$/,
    ],
    ['IN_PROGRESS', PENDING, '2026-12-26T06:30:00.000Z', /Check again after 26 Dec 2026, 12:00/],
    ['CAPTURE_PROBLEM', aCaptureProblem(), null, /couldn't be recorded: Razorpay captured ₹4,000/],
  ])('%s, asked with one click', async (outcome, payment, releasableAt, text) => {
    const { posts, user } = await open(
      [page(PENDING), page()],
      { [PATH]: answer(outcome, payment, releasableAt) },
      '/payments?view=progress',
    );
    await click(user, 'Check payment');
    expect(await within(dialog()).findByText(text)).toBeVisible();
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ['GATEWAY_BUSY', 503],
    ['GATEWAY_ERROR', 502],
  ])('%s is "try again later", never a failed payment', async (code, status) => {
    const busy = { ...refusal(status, code, 'Nothing changed.'), headers: { 'Retry-After': '30' } };
    const { posts, user } = await open(page(PENDING), { [PATH]: busy }, '/payments?view=progress');
    await click(user, 'Check payment');
    expect(await within(dialog()).findByText('Try again later')).toBeVisible();
    expect(within(dialog()).getByRole('button', { name: /^Try again in \d+ s$/ })).toBeDisabled();
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    expect(dialog()).not.toHaveTextContent(/failed|wasn't made/i);
    expect(posts()).toHaveLength(1); // never asked again by itself
  });
});

describe('A payment Razorpay took wrongly', () => {
  const PROBLEM = aCaptureProblem();
  const PATH = `/api/v1/payments/${PROBLEM.id}`;
  const refund = (overrides: Parameters<typeof aRazorpayRefund>[0]) =>
    aRazorpayRefund({ number: null, amountPaise: 400_000, ...overrides });
  const withRefund = (overrides: Parameters<typeof aRazorpayRefund>[0], actions = false) =>
    aCaptureProblem({
      captureRefund: refund(overrides),
      ...(actions ? {} : { allowedActions: [] }),
    });

  it('"Needs you", not "Failed": the tenant`s money has gone', async () => {
    await open(page(PROBLEM));
    const row = (await screen.findByText('Razorpay captured ₹4,000, not ₹5,000.')).closest('tr');
    expect(row).toHaveTextContent('Needs you');
    expect(row).not.toHaveTextContent('Failed');
  });

  it('dealt with by hand: final, says what was done, and leaves the list', async () => {
    const { posts, user } = await open([page(PROBLEM), page()], {
      [`POST ${PATH}/resolve-capture-problem`]: { body: { payment: PROBLEM } },
    });
    await click(user, 'Dealt with…');
    expect(dialog()).toHaveTextContent("can't be undone");
    await user.type(screen.getByLabelText('What you did about it'), 'Recorded as cash');
    await click(user, 'Mark as dealt with');
    expect(await within(dialog()).findByText(/^Marked as dealt with/)).toBeVisible();
    expect(await screen.findByText('No payment needs you.')).toBeInTheDocument();
    expect(posts().map((r) => r.body)).toEqual([{ note: 'Recorded as cash' }]);
  });

  it.each([
    ['REQUESTED', null, /₹4,000 is requested\..*hasn't confirmed/],
    ['PENDING', null, /₹4,000 is pending\..*5 working days/],
    ['PROCESSED', null, /₹4,000 is processed\..*has sent it back/],
    ['FAILED', 'Not enough balance', /₹4,000 failed\. It wasn't sent: Not enough balance\./],
  ] as const)('refunding it: %s', async (state, failureReason, text) => {
    const { posts, user } = await open([page(PROBLEM), page(withRefund({ state }))], {
      [`POST ${PATH}/refund-capture-problem`]: {
        status: 201,
        body: { payment: PROBLEM, razorpayRefund: refund({ state, failureReason }), warnings: [] },
      },
    });
    await click(user, 'Refund');
    await user.dblClick(within(dialog()).getByRole('button', { name: 'Refund it' }));
    expect(await within(dialog()).findByText(text)).toBeVisible();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).toBeUndefined();
  });

  it('Razorpay busy while asking: nothing was sent, so it is "try again later"', async () => {
    const { user } = await open(page(PROBLEM), {
      [`POST ${PATH}/refund-capture-problem`]: refusal(503, 'GATEWAY_BUSY', 'Too many requests.'),
    });
    await click(user, 'Refund');
    await click(user, 'Refund it');
    expect(await within(dialog()).findByText('Try again later')).toBeVisible();
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('recorded but not sent yet (RAZORPAY_BUSY): requested, with the warning, not failed', async () => {
    const { user } = await open(page(PROBLEM), {
      [`POST ${PATH}/refund-capture-problem`]: {
        status: 201,
        body: {
          payment: PROBLEM,
          razorpayRefund: refund({ state: 'REQUESTED' }),
          warnings: [{ code: 'RAZORPAY_BUSY', message: "It isn't sent yet." }],
        },
      },
    });
    await click(user, 'Refund');
    await click(user, 'Refund it');
    expect(await within(dialog()).findByText("It isn't sent yet.")).toBeVisible();
    expect(dialog()).toHaveTextContent('is requested');
    expect(dialog()).not.toHaveTextContent(/failed/i);
  });

  it.each([
    ['REQUESTED', 'Requested', true],
    ['PENDING', 'Pending', true],
    ['PROCESSED', 'Processed', false],
    ['FAILED', 'Failed', false],
  ] as const)('its row says where the refund stands: %s', async (state, badge, checkable) => {
    await open(page(withRefund({ state }, state === 'FAILED')));
    const row = (await screen.findByText('Refund:')).closest('tr') as HTMLElement;
    expect(within(row).getByText(badge)).toBeVisible();
    expect(within(row).queryAllByRole('button', { name: 'Check refund' })).toHaveLength(
      checkable ? 1 : 0,
    );
    expect(within(row).queryAllByRole('button', { name: 'Refund' })).toHaveLength(
      state === 'FAILED' ? 1 : 0,
    );
  });

  it('Check refund asks about that refund, and shows the answer after the row has gone', async () => {
    const unfinished = withRefund({ state: 'PENDING' });
    const { posts, user } = await open([page(unfinished), page()], {
      [`POST /api/v1/razorpay-refunds/${unfinished.captureRefund?.id}/check`]: {
        body: { kind: 'CAPTURE_PROBLEM', razorpayRefund: refund({}), problem: null },
      },
    });
    await click(user, 'Check refund');
    expect(await within(dialog()).findByText(/₹4,000 is processed\./)).toBeVisible();
    expect(await screen.findByText('No payment needs you.')).toBeInTheDocument();
    expect(posts()).toHaveLength(1);
  });

  it('Check refund, Razorpay busy: try again later, with the button counting down', async () => {
    const unfinished = withRefund({ state: 'REQUESTED' });
    const { user } = await open(page(unfinished), {
      [`POST /api/v1/razorpay-refunds/${unfinished.captureRefund?.id}/check`]: {
        ...refusal(503, 'GATEWAY_BUSY', 'Too many requests.'),
        headers: { 'Retry-After': '60' },
      },
    });
    await click(user, 'Check refund');
    expect(await within(dialog()).findByText('Try again later')).toBeVisible();
    expect(within(dialog()).getByRole('button', { name: /^Try again in/ })).toBeDisabled();
    expect(dialog()).not.toHaveTextContent(/failed/i);
  });
});
