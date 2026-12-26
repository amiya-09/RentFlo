import { screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import App from '@/App';
import type { RazorpayRefundListItem } from '@/api/refunds';
import { aRazorpayRefund, aRefundRow, DEPOSIT_ID, INVOICE_ID, LEASE_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const page = (...items: RazorpayRefundListItem[]) => ({ body: { items, nextCursor: null } });

function open(
  list: Reply | Reply[],
  { route = '/refunds', check }: { route?: string; check?: Reply | Reply[] } = {},
) {
  const api = mockApi({
    'GET /api/v1/razorpay-refunds': list,
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    ...(check === undefined
      ? {}
      : { [`POST /api/v1/razorpay-refunds/${aRefundRow().id}/check`]: check }),
  });
  return { api, ...renderWithApp(<App />, { route }) };
}

const lists = (api: ReturnType<typeof open>['api']) =>
  api.requests.filter(({ path }) => path === '/api/v1/razorpay-refunds');

it.each<[string, Record<string, string>, RegExp]>([
  ['/refunds', { unfinished: 'true' }, /waiting for Razorpay/],
  ['/refunds?view=unfinished', { unfinished: 'true' }, /waiting for Razorpay/],
  ['/refunds?view=finished', { unfinished: 'false' }, /has finished yet/],
  ['/refunds?view=all', {}, /has gone through Razorpay yet/],
  ['/refunds?view=nonsense', { unfinished: 'true' }, /waiting for Razorpay/],
])('%s asks for %o', async (route, query, empty) => {
  const { api } = open(page(), { route });
  expect(await screen.findByText(empty)).toBeVisible();
  expect(lists(api)[0]?.query).toEqual(query);
});

it('a row says how much, to whom, for which flat, and where it stands', async () => {
  open(page(aRefundRow()));
  const row = (await screen.findByRole('link', { name: 'Deposit' })).closest('tr')!;
  expect(row).toHaveTextContent('RFD-2026-000001');
  expect(row).toHaveTextContent('Priya Sharma');
  expect(row).toHaveTextContent('101, Sunrise Apartments');
  expect(row).toHaveTextContent('₹10,000');
  expect(row).toHaveTextContent('Requested');
  expect(within(row).getByRole('button', { name: 'Check refund' })).toBeVisible();
});

it.each<[string, Partial<RazorpayRefundListItem>, string]>([
  ['Deposit', { kind: 'DEPOSIT' }, `/deposits/${DEPOSIT_ID}`],
  ['Lease credit', { kind: 'CREDIT', depositId: null }, `/leases/${LEASE_ID}/credit`],
  [
    'Payment that went wrong',
    { kind: 'CAPTURE_PROBLEM', depositId: null, number: null },
    `/invoices/${INVOICE_ID}`,
  ],
])('%s links to its own page', async (label, overrides, href) => {
  open(page(aRefundRow(overrides)));
  expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href);
});

it('no Check on a finished one', async () => {
  open(page(aRefundRow({ state: 'PROCESSED', allowedActions: [] })), {
    route: '/refunds?view=all',
  });
  await screen.findByText('Processed');
  expect(screen.queryByRole('button', { name: 'Check refund' })).toBeNull();
});

it('Check refund: the answer stays although the refund leaves the list', async () => {
  const { user, api } = open([page(aRefundRow()), page()], {
    check: { body: { kind: 'DEPOSIT', razorpayRefund: aRazorpayRefund(), problem: null } },
  });
  await user.click(await screen.findByRole('button', { name: 'Check refund' }));
  const dialog = await screen.findByRole('dialog');
  expect(
    await within(dialog).findByText(/Refund RFD-2026-000001 of ₹10,000 is processed/),
  ).toBeVisible();
  expect(await screen.findByText('No refund is waiting for Razorpay.')).toBeInTheDocument();
  expect(dialog).toBeVisible();
  expect(lists(api)).toHaveLength(2);
  expect(api.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
});

it('Razorpay not answering says so, and can be asked again', async () => {
  const { user } = open(page(aRefundRow()), {
    check: [
      refusal(502, 'GATEWAY_ERROR', "Razorpay didn't answer."),
      { body: { kind: 'DEPOSIT', razorpayRefund: aRazorpayRefund(), problem: null } },
    ],
  });
  await user.click(await screen.findByRole('button', { name: 'Check refund' }));
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/is processed/)).toBeVisible();
});

it('a list that fails to load can be asked for again', async () => {
  const { user } = open([refusal(500, 'INTERNAL_ERROR'), page(aRefundRow())]);
  expect(await screen.findByText("Couldn't load the refunds")).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('link', { name: 'Deposit' })).toBeVisible();
});
