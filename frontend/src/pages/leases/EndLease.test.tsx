import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import {
  aLeaseDetail,
  anEndedLease,
  anEndPreview,
  aPendingDepositPayment,
  LEASE_ID,
  RENEWAL_ID,
} from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

type Routes = Parameters<typeof mockApi>[0];
const PATH = `/api/v1/leases/${LEASE_ID}`;
const SETTINGS = { body: { settings: { timezone: 'Asia/Kolkata' } } };
const NOTICE = aLeaseDetail({ status: 'NOTICE', moveOutDate: '2026-12-20' });
const dateRefusal = (message: string): Reply => ({
  status: 400,
  body: { error: { message: 'Bad', details: [{ path: ['moveOutDate'], message }] } },
});
const setLastDay = (value: string) =>
  fireEvent.change(screen.getByLabelText('Their last day'), { target: { value } });

async function open(page: string, routes: Routes = {}, lease = aLeaseDetail()) {
  const api = mockApi({
    [`GET ${PATH}`]: { body: { lease } },
    [`GET ${PATH}/end-preview`]: { body: anEndPreview() },
    'GET /api/v1/settings': SETTINGS,
    ...routes,
  });
  const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/${page}` });
  await screen.findByRole('link', { name: /^Flat 101/ });
  const previews = () =>
    api.requests.filter((r) => r.path.endsWith('-preview')).map((r) => r.query.moveOutDate);
  return { api, previews, ...view };
}

describe('End a lease', () => {
  it('asks for the last day first: nothing is previewed or can be confirmed without it', async () => {
    const { previews } = await open('end');
    expect(screen.getByLabelText('Their last day')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'End the lease' })).toBeDisabled();
    setLastDay('0002-12-20'); // a year half typed
    expect(screen.getByRole('button', { name: 'End the lease' })).toBeDisabled();
    expect(previews()).toEqual([]);
  });

  it("under notice, starts from the notice's day", async () => {
    const { previews } = await open('end', {}, NOTICE);
    expect(
      await screen.findByRole('button', { name: 'End the lease on 20 Dec 2026' }),
    ).toBeEnabled();
    expect(previews()).toEqual(['2026-12-20']);
  });

  it('shows what it will write, then ends it on that day and says what was written', async () => {
    const warning = 'No rent was billed for October 2026.';
    const { api, previews, user } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: {
          body: anEndPreview({
            creditNotes: [
              {
                invoiceId: 'f1',
                number: 'INV-2026-000009',
                month: '2026-12',
                amountPaise: 532_258,
                alreadyCreditedPaise: 0,
                reason: 'Unused days after move-out on 2026-12-20 (11 of 31 days)',
              },
            ],
            creditBalancePaise: 10_000,
            warnings: [{ code: 'UNBILLED_MONTHS', message: warning }],
          }),
        },
        [`POST ${PATH}/end`]: { body: anEndedLease() },
      },
      NOTICE,
    );
    expect(await screen.findByText(/Credit note of ₹5,322.58 on INV-2026-000009/)).toBeVisible();
    expect(screen.getByText('₹30,000 of ₹30,000')).toBeVisible();
    expect(screen.getByText('₹100')).toBeVisible();
    expect(screen.getByText(warning)).toBeVisible();

    await user.type(screen.getByLabelText('Note (optional)'), ' Keys returned ');
    await user.click(screen.getByRole('button', { name: 'End the lease on 20 Dec 2026' }));
    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expectNotice(
      'Ended the lease, with 20 Dec 2026 as its last day. The deposit, ₹30,000, is now to be settled.',
    );
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({
      moveOutDate: '2026-12-20',
      note: 'Keys returned',
    });
    expect(previews()).toHaveLength(1); // not asked again of a lease that has ended
  });

  it('another day needs its own preview before it can be confirmed', async () => {
    let answer = () => {};
    const { previews } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: async ({ query }) => {
          if (query.moveOutDate === '2026-12-22') {
            await new Promise<void>((resolve) => (answer = resolve));
          }
          return { body: anEndPreview() };
        },
      },
      NOTICE,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /20 Dec 2026/ })).toBeEnabled());
    setLastDay('2026-12-22');
    const confirm = screen.getByRole('button', { name: 'End the lease on 22 Dec 2026' });
    expect(confirm).toBeDisabled();
    expect(screen.queryByText('What this will do')).not.toBeInTheDocument();
    await waitFor(() => expect(previews()).toEqual(['2026-12-20', '2026-12-22']));
    answer();
    await waitFor(() => expect(confirm).toBeEnabled());
  });

  it('a day the server refuses is explained under it, and cannot be confirmed', async () => {
    const message = "The last day can't be after today (2026-12-26). Record notice instead.";
    await open('end', { [`GET ${PATH}/end-preview`]: dateRefusal(message) });
    setLastDay('2027-03-01');
    await screen.findByText(message);
    expect(fieldOf('Their last day')).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^End the lease on/ })).toBeDisabled();
  });

  it('a renewal draft in the way: links to it', async () => {
    const message = 'This lease has a renewal draft from 2027-01-01. Cancel that draft first.';
    await open(
      'end',
      { [`GET ${PATH}/end-preview`]: refusal(409, 'RENEWAL_DRAFT_EXISTS', message) },
      { ...NOTICE, renewedBy: { id: RENEWAL_ID, status: 'DRAFT', startDate: '2027-01-01' } },
    );
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open the renewal draft' })).toHaveAttribute(
      'href',
      `/leases/${RENEWAL_ID}`,
    );
  });

  it('no answer: says to look first', async () => {
    const { user } = await open('end', { [`POST ${PATH}/end`]: { networkError: true } }, NOTICE);
    const confirm = await screen.findByRole('button', { name: 'End the lease on 20 Dec 2026' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    expect(await screen.findByText(/couldn't tell if that was saved/)).toBeVisible();
  });
});

describe('A deposit payment in progress', () => {
  const blocked = refusal(
    409,
    'PAYMENT_IN_PROGRESS',
    "Priya's online payment of ₹10,000 on INV-2026-000002 is in progress.",
  );
  const pending = aPendingDepositPayment();
  const rent = { ...aPendingDepositPayment({ id: 'other' }) };
  rent.invoice = { ...rent.invoice, type: 'RENT' };
  const list = { body: { items: [rent, pending], nextCursor: null } };
  const CHECK = `POST /api/v1/payments/${pending.id}/check`;

  it('checked and not paid: the way is clear, and the preview comes by itself', async () => {
    const { api, user } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: [blocked, { body: anEndPreview() }],
        'GET /api/v1/payments': list,
        [CHECK]: { body: { outcome: 'NOT_PAID', releasableAt: null, payment: pending } },
      },
      NOTICE,
    );
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    expect(await screen.findByText(/wasn't made, so it's no longer in the way/)).toBeVisible();
    expect(screen.queryByText(/is in progress\.$/)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'End the lease on 20 Dec 2026' })).toBeEnabled(),
    );
    // Only the deposit's payment, on this lease, and only those still pending.
    expect(api.requests.find((r) => r.path === '/api/v1/payments')?.query).toMatchObject({
      leaseId: LEASE_ID,
      status: 'PENDING',
    });
    expect(api.requests.filter((r) => r.path.endsWith('/check'))).toHaveLength(1);
  });

  it("still in progress: says when to check again, in the Owner's time zone", async () => {
    const { user } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: blocked,
        'GET /api/v1/payments': list,
        [CHECK]: {
          body: {
            outcome: 'IN_PROGRESS',
            releasableAt: '2026-12-26T06:31:00.000Z',
            payment: pending,
          },
        },
      },
      NOTICE,
    );
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    expect(await screen.findByText(/Check again after 26 Dec 2026, 12:01 pm/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check payment' })).toBeVisible();
    expect(screen.getByRole('button', { name: /^End the lease on/ })).toBeDisabled();
  });

  it('finished by itself meanwhile: nothing to check', async () => {
    const { user } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: [blocked, { body: anEndPreview() }],
        'GET /api/v1/payments': { body: { items: [], nextCursor: null } },
      },
      NOTICE,
    );
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    expect(await screen.findByText('No payment is in progress any more.')).toBeVisible();
  });

  it('Razorpay not answering is shown beside the button, which waits', async () => {
    const { user } = await open(
      'end',
      {
        [`GET ${PATH}/end-preview`]: blocked,
        'GET /api/v1/payments': list,
        [CHECK]: {
          ...refusal(503, 'GATEWAY_BUSY', 'Razorpay is busy.'),
          headers: { 'Retry-After': '30' },
        },
      },
      NOTICE,
    );
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    expect(await screen.findByText('Razorpay is busy.')).toBeVisible();
    expect(screen.getByRole('button', { name: /^Try again in \d+ s$/ })).toBeDisabled();
  });
});

describe('Back out', () => {
  it('previews without a date, ends it, and sends no note when there is none', async () => {
    const { api, user } = await open(
      'back-out',
      {
        [`GET ${PATH}/back-out-preview`]: {
          body: { ...anEndPreview({ deposit: null }), lastDay: '2026-12-31' },
        },
        [`POST ${PATH}/back-out`]: { body: anEndedLease() },
      },
      aLeaseDetail({ startDate: '2027-01-01', allowedActions: ['BACK_OUT'] }),
    );
    expect(await screen.findByText(/nothing to bill or credit/)).toBeVisible();
    expect(screen.getByText(/was to start on 1 Jan 2027/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'End it: they backed out' }));
    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({});
  });

  it('refused: the reason, and no confirming', async () => {
    const message = 'They have lived here since 2026-12-01. End the lease instead.';
    await open(
      'back-out',
      { [`GET ${PATH}/back-out-preview`]: refusal(409, 'INVALID_STATUS', message) },
      aLeaseDetail({ allowedActions: ['BACK_OUT'] }),
    );
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('button', { name: 'End it: they backed out' })).toBeDisabled();
  });
});

describe('Change the deposit', () => {
  const change = {
    fromPaise: 3_000_000,
    toPaise: 4_000_000,
    heldPaise: 3_000_000,
    stoppedInvoice: null,
    newInvoice: { id: 'f9', number: 'INV-2026-000009', amountPaise: 1_000_000 },
    releasedPaise: 0,
    creditApplied: [],
  };
  const submit = () => screen.getByRole('button', { name: 'Change deposit' });

  it('says what it will do while typing, then what it did', async () => {
    const { api, user } = await open('deposit', {
      [`POST ${PATH}/deposit-amount`]: { body: { lease: aLeaseDetail(), depositChange: change } },
    });
    await user.type(screen.getByLabelText('New deposit'), '30000');
    expect(screen.queryByText(/deposit invoice/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Reason'), 'Renegotiated');
    await user.click(submit());
    expect(await screen.findByText('The deposit is already ₹30,000.')).toBeVisible();

    await user.clear(screen.getByLabelText('New deposit'));
    await user.type(screen.getByLabelText('New deposit'), '40000');
    expect(screen.getByText('Bills ₹10,000 on a new deposit invoice.')).toBeVisible();
    await user.click(submit());
    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expectNotice('Changed the deposit from ₹30,000 to ₹40,000. Billed ₹10,000 on INV-2026-000009.');
    expect(api.requests.filter((r) => r.method === 'POST').map((r) => r.body)).toEqual([
      { depositPaise: 4_000_000, reason: 'Renegotiated' },
    ]);
  });

  it('a payment in the way: checked, the refusal goes, and the change can be sent again', async () => {
    const paid = aPendingDepositPayment({ status: 'SUCCEEDED' });
    const { user } = await open('deposit', {
      [`POST ${PATH}/deposit-amount`]: [
        refusal(409, 'PAYMENT_IN_PROGRESS', 'A payment is in progress.'),
        { body: { lease: aLeaseDetail(), depositChange: change } },
      ],
      'GET /api/v1/payments': { body: { items: [aPendingDepositPayment()], nextCursor: null } },
      [`POST /api/v1/payments/${paid.id}/check`]: {
        body: { outcome: 'PAID', releasableAt: null, payment: paid },
      },
    });
    await user.type(screen.getByLabelText('New deposit'), '40000');
    await user.type(screen.getByLabelText('Reason'), 'Renegotiated');
    await user.click(submit());
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    expect(await screen.findByText(/has arrived/)).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText('A payment is in progress.')).not.toBeInTheDocument(),
    );
    await user.click(submit());
    expect(await screen.findByRole('heading', { name: /^Lease of 101/ })).toBeVisible();
  });

  it('a refusal about the amount goes under it, once', async () => {
    const message = 'The deposit is already ₹40,000.';
    const { user } = await open('deposit', {
      [`POST ${PATH}/deposit-amount`]: {
        status: 400,
        body: { error: { message, details: [{ path: ['depositPaise'], message }] } },
      },
    });
    await user.type(screen.getByLabelText('New deposit'), '40000');
    await user.type(screen.getByLabelText('Reason'), 'Renegotiated');
    await user.click(submit());
    await screen.findByText(message);
    expect(fieldOf('New deposit')).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
  });
});
