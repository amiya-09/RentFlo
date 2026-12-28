import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { endSession } from '@/lib/session';
import { SETTLE_MS, forgetRazorpay, scriptAddedOn } from '@/lib/razorpayScript';
import { reloadPage } from '@/lib/reloadPage';
import { LocationProbe } from '@/test/LocationProbe';
import { blockByPolicy, checkout, fakeRazorpay } from '@/test/fakeRazorpay';
import { mockApi, type Reply, type ReplyFn } from '@/test/mockApi';
import {
  MY_INVOICE_ID,
  MY_PAYMENT_ID,
  myInvoice,
  myInvoiceDetail,
  myLease,
  myPayment,
  myPaymentListItem,
  page,
} from '@/test/portalFixtures';
import { TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

// jsdom has no page loads. What a real one does to the script is what this does.
vi.mock('@/lib/reloadPage', () => ({ reloadPage: vi.fn() }));

const ME = '/api/v1/me';
const INVOICE = `GET ${ME}/invoices/${MY_INVOICE_ID}`;
const PAY = `POST ${ME}/invoices/${MY_INVOICE_ID}/pay`;
const VERIFY = `POST ${ME}/payments/${MY_PAYMENT_ID}/verify`;
const LOOK = `GET ${ME}/payments/${MY_PAYMENT_ID}`;
const PAY_PAGE = `/my/invoices/${MY_INVOICE_ID}/pay`;
const PROOF = { razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' };

const started: Reply = { status: 201, body: checkout() };
const invoice = (overrides = {}): Reply => ({ body: { invoice: myInvoiceDetail(overrides) } });
const verified = (outcome: string, overrides = {}): Reply => ({
  body: { outcome, payment: myPaymentListItem(overrides), invoice: myInvoiceDetail() },
});

afterEach(() => {
  vi.mocked(reloadPage).mockReset();
  vi.restoreAllMocks();
  forgetRazorpay();
});

interface Setup {
  script?: 'loads' | 'refused';
  route?: string | { pathname: string; state: unknown };
}

function open(
  routes: Record<string, Reply | Reply[] | ReplyFn> = {},
  { script = 'loads', route = PAY_PAGE }: Setup = {},
) {
  const razorpay = fakeRazorpay({ script });
  vi.mocked(reloadPage).mockImplementation(forgetRazorpay);
  const api = mockApi({
    [INVOICE]: invoice(),
    [PAY]: started,
    [`GET ${ME}/invoices`]: page([myInvoice()]),
    [`GET ${ME}/payments`]: page([]),
    [`GET ${ME}/leases`]: page([myLease()]),
    ...routes,
  });
  const app = renderWithApp(
    <>
      <App />
      <LocationProbe />
    </>,
    { route, auth: { user: TEST_TENANT } },
  );
  return { ...app, api, razorpay };
}

const payButton = () => screen.findByRole('button', { name: 'Pay' });
const sentTo = (api: ReturnType<typeof mockApi>, path: string) =>
  api.requests.filter((r) => r.method === 'POST' && r.path.endsWith(path));

// Opens the window, and waits until it's there.
async function openWindow(setup: ReturnType<typeof open>) {
  await setup.user.click(await payButton());
  await waitFor(() => expect(setup.razorpay.open).toHaveBeenCalled());
}

const headed = (name: string) => screen.findByRole('heading', { name });

describe('before the window opens', () => {
  it('offers all that is due, opens the window for it and nothing before', async () => {
    const setup = open();
    expect(await screen.findByLabelText('Amount')).toHaveValue('15000');
    expect(setup.razorpay.scripts).toEqual([]);
    await openWindow(setup);
    expect(sentTo(setup.api, '/pay')[0]?.body).toEqual({ amountPaise: 1_500_000 });
    expect(screen.getByRole('button', { name: 'Opening…' })).toBeDisabled();
    expect(screen.getByText("Razorpay's payment window is open.")).toBeInTheDocument();
  });

  it('pays a part, and goes on with a payment they started', async () => {
    const mine = myPayment({
      status: 'PENDING',
      amountPaise: 400_000,
      paidOn: null,
      receiptNumber: null,
    });
    const setup = open({ [INVOICE]: invoice({ payments: [mine] }) });
    const amount = await screen.findByLabelText('Amount');
    expect(amount).toHaveValue('4000');
    expect(screen.getByText(/You started a payment of ₹4,000/)).toBeInTheDocument();
    await setup.user.clear(amount);
    await setup.user.type(amount, '2,500.50');
    await openWindow(setup);
    expect(sentTo(setup.api, '/pay')[0]?.body).toEqual({ amountPaise: 250_050 });
  });

  it('puts an amount that is none, or too high, under the field and there the focus', async () => {
    const text = 'You can pay at most ₹7,000 now: ₹8,000 is being paid by Rohan.';
    const setup = open({
      [PAY]: {
        status: 400,
        body: {
          error: {
            message: 'Validation failed',
            details: [{ path: ['amountPaise'], message: text }],
          },
        },
      },
    });
    const amount = await screen.findByLabelText('Amount');
    await setup.user.clear(amount);
    await setup.user.click(await payButton());
    expect(await screen.findByText('Enter an amount.')).toBeInTheDocument();
    expect(setup.razorpay.scripts).toEqual([]);

    await setup.user.type(amount, '15000');
    await setup.user.click(await payButton());
    expect(await screen.findByText(text)).toBeInTheDocument();
    await waitFor(() => expect(amount).toHaveFocus());
    expect(amount).toHaveAccessibleDescription(expect.stringContaining('at most ₹7,000'));
    expect(setup.razorpay.open).not.toHaveBeenCalled();
  });

  it('makes no order when the script does not load, and the next try starts clean', async () => {
    const setup = open({}, { script: 'refused' });
    await setup.user.click(await payButton());
    const heading = await headed(
      "Razorpay's payment window couldn't be loaded, so nothing was started and you haven't been charged.",
    );
    await waitFor(() => expect(heading).toHaveFocus());
    expect(sentTo(setup.api, '/pay')).toEqual([]);
    setup.razorpay.control.script = 'loads';
    await openWindow(setup);
  });

  it("makes no order when our security settings block Razorpay's window, and says so", async () => {
    const setup = open();
    await setup.user.click(await payButton());
    blockByPolicy('frame-src', 'https://api.razorpay.com/v1/checkout/public');
    await headed(
      "This page's security settings blocked Razorpay's payment window, so it wasn't opened and you haven't been charged.",
    );
    expect(
      screen.getByText(/frame-src: https:\/\/api\.razorpay\.com\/v1\/checkout\/public/),
    ).toBeInTheDocument();
    expect(sentTo(setup.api, '/pay')).toEqual([]);
    expect(setup.razorpay.open).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Pay' })).not.toBeInTheDocument(); // it won't help
  });

  it('opens nothing when the block comes while the order is made', async () => {
    const setup = open({
      [PAY]: () => {
        blockByPolicy('frame-src', 'https://api.razorpay.com/v1/checkout/public');
        return started;
      },
    });
    await setup.user.click(await payButton());
    await screen.findByText(/Trying again won't help/);
    expect(setup.razorpay.open).not.toHaveBeenCalled();
  });

  it("refuses a key that isn't a test key", async () => {
    const setup = open({ [PAY]: { status: 201, body: checkout({ keyId: 'rzp_live_x' }) } });
    await setup.user.click(await payButton());
    await headed("The payment window wasn't opened and you haven't been charged.");
    expect(setup.razorpay.open).not.toHaveBeenCalled();
  });

  it('reads the invoice again when it was paid meanwhile', async () => {
    const paid = { status: 'PAID', balancePaise: 0, availablePaise: 0, canPay: false } as const;
    const setup = open({
      [INVOICE]: [invoice(), invoice(paid)],
      [PAY]: refusal(409, 'INVALID_STATUS', 'INV-2026-000012 is already paid.'),
    });
    await setup.user.click(await payButton());
    expect(await screen.findByText('INV-2026-000012 is already paid.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText('Amount')).not.toBeInTheDocument());
  });

  it.each([
    ['PAYMENT_ARRIVED', 'Your payment of ₹15,000 has just arrived, so nothing new was started.'],
    ['PAYMENT_IN_PROGRESS', 'Your bank has approved your payment. Wait a few minutes.'],
  ])("shows the API's words for %s", async (code, text) => {
    const setup = open({ [PAY]: refusal(409, code, text) });
    await setup.user.click(await payButton());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(setup.razorpay.open).not.toHaveBeenCalled();
  });

  it('asks before paying beside a payment the Owner is checking', async () => {
    const text = 'Your payment of ₹15,000 is being checked. Paying again may mean paying twice.';
    const setup = open({ [PAY]: [refusal(409, 'PAYMENT_NEEDS_CHECK', text), started] });
    await setup.user.click(await payButton());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Not now' })).toHaveAttribute(
      'href',
      `/my/invoices/${MY_INVOICE_ID}`,
    );
    await setup.user.click(screen.getByRole('button', { name: 'Pay anyway' }));
    await waitFor(() => expect(setup.razorpay.open).toHaveBeenCalled());
    expect(sentTo(setup.api, '/pay').map((r) => r.body)).toEqual([
      { amountPaise: 1_500_000 },
      { amountPaise: 1_500_000, confirmNeedsCheck: true },
    ]);
  });

  it.each([
    [503, 'GATEWAY_BUSY'],
    [503, 'SERVER_BUSY'],
    [429, 'RATE_LIMITED'],
  ])('counts down after a %i %s', async (status, code) => {
    const text = "Razorpay isn't answering right now. You haven't been charged.";
    const setup = open({
      [PAY]: { ...refusal(status, code, text), headers: { 'Retry-After': '30' } },
    });
    await setup.user.click(await payButton());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Try again in \d+ s/ })).toBeDisabled();
  });

  it.each([
    ['no answer', { networkError: true } as Reply],
    ['OUTCOME_UNKNOWN', refusal(503, 'OUTCOME_UNKNOWN')],
    ['a 500', refusal(500, 'INTERNAL')],
  ])("says it can't tell after %s, and pays the same amount again", async (_what, first) => {
    const setup = open({ [PAY]: [first, started] });
    await setup.user.click(await payButton());
    await headed("We couldn't tell whether the payment was started.");
    await openWindow(setup);
    const [one, two] = sentTo(setup.api, '/pay');
    expect(two?.body).toEqual(one?.body);
  });

  it('opens no window on another page', async () => {
    let answer: (reply: Reply) => void = () => undefined;
    const setup = open({ [PAY]: () => new Promise<Reply>((resolve) => (answer = resolve)) });
    await setup.user.click(await payButton());
    await waitFor(() => expect(sentTo(setup.api, '/pay')).toHaveLength(1));
    await setup.user.click(screen.getByRole('link', { name: 'Payments' }));
    await act(async () => answer(started));
    await headed('Payments');
    await act(() => new Promise((resolve) => setTimeout(resolve, 2 * SETTLE_MS)));
    expect(setup.razorpay.open).not.toHaveBeenCalled();
  });
});

describe('after the window', () => {
  it('confirms a payment and gives the receipt', async () => {
    const setup = open({ [VERIFY]: verified('PAID', { creditedPaise: 50_000 }) });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    const heading = await headed('₹15,000 received.');
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText(/Receipt RCT-2026-000007\. ₹500 was more/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download receipt' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay' })).not.toBeInTheDocument();
    expect(sentTo(setup.api, '/verify')).toHaveLength(1);
  });

  it('keeps Pay off while it is being confirmed', async () => {
    const setup = open({
      [VERIFY]: verified('CONFIRMING', { status: 'PENDING' }),
      [LOOK]: { body: { payment: myPaymentListItem({ status: 'PENDING' }) } },
    });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    await headed("We're confirming your payment. Don't pay again.");
    expect(screen.queryByLabelText('Amount')).not.toBeInTheDocument();
  });

  it("never says it didn't work when our server doesn't answer", async () => {
    const setup = open({ [VERIFY]: { networkError: true } });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    await headed("Razorpay says you've paid. We couldn't confirm it yet. Don't pay again.");
    expect(screen.queryByRole('button', { name: 'Pay' })).not.toBeInTheDocument();
  });

  it('tells them the Owner has to look, and not to pay again', async () => {
    const setup = open({ [VERIFY]: verified('NEEDS_CHECK', { status: 'NEEDS_CHECK' }) });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    await headed('Your payment reached Razorpay but needs a check by the Owner.');
    expect(screen.queryByRole('button', { name: 'Pay' })).not.toBeInTheDocument();
  });

  it('closed without a result: no payment has reached us yet', async () => {
    const setup = open();
    await openWindow(setup);
    act(() => setup.razorpay.window().modal.ondismiss());
    const heading = await headed('The payment window was closed. No payment has reached us yet.');
    await waitFor(() => expect(heading).toHaveFocus());
    await openWindow(setup); // and they can go on
    expect(setup.razorpay.scripts).toHaveLength(1);
  });

  it('closed after a declined try: with the reason', async () => {
    const setup = open();
    await openWindow(setup);
    setup.razorpay.decline('Your card was declined by the bank');
    act(() => setup.razorpay.window().modal.ondismiss());
    await headed('Razorpay says: Your card was declined by the bank. No payment has reached us.');
  });

  it('blocked while open: loads the page again, and the message is still there', async () => {
    const setup = open();
    await openWindow(setup);
    act(() => blockByPolicy('connect-src', 'https://api.razorpay.com/v1/payments'));
    expect(reloadPage).toHaveBeenCalledTimes(1);
    setup.unmount();
    open(
      {},
      {
        route: {
          pathname: PAY_PAGE,
          state: { payProblem: { kind: 'BLOCKED_OPEN', what: 'connect-src: x' } },
        },
      },
    );
    await headed(
      "This page's security settings blocked part of Razorpay's window, so we closed it.",
    );
    expect(screen.getByText(/don't pay again: it shows here by itself/)).toBeInTheDocument();
  });
});

describe('leaving the payment screen', () => {
  it('loads the page again, so the script is gone', async () => {
    const setup = open();
    await openWindow(setup);
    act(() => setup.razorpay.window().modal.ondismiss());
    expect(scriptAddedOn()).toBe(PAY_PAGE);
    await setup.user.click(await screen.findByRole('link', { name: 'Payments' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/my/payments');
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(scriptAddedOn()).toBeNull();
  });

  it("doesn't, when nothing was loaded", async () => {
    const setup = open();
    await payButton();
    await setup.user.click(screen.getByRole('link', { name: 'Payments' }));
    await headed('Payments');
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it('waits while a payment is being confirmed, says the result where they are, then loads', async () => {
    let answer: (reply: Reply) => void = () => undefined;
    const setup = open({ [VERIFY]: () => new Promise<Reply>((resolve) => (answer = resolve)) });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    await setup.user.click(screen.getByRole('link', { name: 'Invoices' }));
    await headed('Invoices');
    expect(
      screen.getByText(
        "We're confirming your payment of ₹15,000 on INV-2026-000012. Don't pay again.",
      ),
    ).toBeInTheDocument();
    await screen.findByText(/^INV-2026-000012 · /);
    expect(screen.queryByRole('link', { name: /^Pay INV/ })).not.toBeInTheDocument();
    expect(reloadPage).not.toHaveBeenCalled();

    await act(async () => answer(verified('PAID')));
    expect(
      await screen.findByText('INV-2026-000012: ₹15,000 received. Receipt RCT-2026-000007.'),
    ).toBeInTheDocument();
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('link', { name: /^Pay INV/ })).toBeInTheDocument();
  });

  it('logs out with a page load, and the next person sees nothing of the payment', async () => {
    const setup = open({
      [VERIFY]: { networkError: true },
      'POST /api/v1/auth/logout': { status: 204 },
    });
    await openWindow(setup);
    act(() => setup.razorpay.window().handler(PROOF));
    await setup.user.click(screen.getByRole('button', { name: 'Log out' }));
    await screen.findByLabelText('Password');
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(setup.queryClient.getQueryCache().getAll()).toEqual([]);
    // and nobody goes on asking about it
    const asked = setup.api.fetch.mock.calls.filter(([url]) => String(url).endsWith('/verify'));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('a session that ends: login says so, also after the page load', async () => {
    const setup = open();
    await openWindow(setup);
    act(() => endSession());
    expect(await screen.findByText(/Your session has ended/)).toBeInTheDocument();
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/login?from=${encodeURIComponent(PAY_PAGE)}`,
    );
    setup.unmount();
    mockApi({ 'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED') });
    renderWithApp(<App />, {
      route: { pathname: '/login', state: { sessionEnded: true } },
      auth: 'refresh',
    });
    expect(await screen.findByText(/Your session has ended/)).toBeInTheDocument();
  });
});

describe('the way to it', () => {
  it('is on the invoice and in the lists, only when something can be paid', async () => {
    const other = myInvoice({ id: 'i2', number: 'INV-2026-000013', canPay: false });
    open({ [`GET ${ME}/invoices`]: page([myInvoice(), other]) }, { route: '/my/invoices' });
    const link = await screen.findByRole('link', { name: 'Pay INV-2026-000012' });
    expect(link).toHaveAttribute('href', PAY_PAGE);
    expect(screen.queryByRole('link', { name: 'Pay INV-2026-000013' })).not.toBeInTheDocument();
  });

  it('says "Continue paying" for one they started', async () => {
    const mine = myPayment({ status: 'PENDING', paidOn: null, receiptNumber: null });
    open({ [INVOICE]: invoice({ payments: [mine] }) }, { route: `/my/invoices/${MY_INVOICE_ID}` });
    const main = await screen.findByRole('main');
    expect(await within(main).findByRole('link', { name: /Continue paying/ })).toHaveAttribute(
      'href',
      PAY_PAGE,
    );
  });
});
