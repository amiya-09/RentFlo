import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import {
  aDraftLease,
  aLeaseDetail,
  anActivatedLease,
  anActivatePreview,
  aRenewalDraft,
  LEASE_ID,
  RENEWAL_ID,
} from '@/test/fixtures';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

type Routes = Parameters<typeof mockApi>[0];
const PATH = `/api/v1/leases/${LEASE_ID}`;
const button = () => screen.getByRole('button', { name: 'Activate' });
const row = (label: string) => screen.getByText(label).parentElement;

async function open(routes: Routes = {}, lease = aDraftLease()) {
  const api = mockApi({
    [`GET /api/v1/leases/${lease.id}`]: { body: { lease } },
    [`GET /api/v1/leases/${lease.id}/activate-preview`]: { body: anActivatePreview() },
    ...routes,
  });
  const view = renderWithApp(<App />, { route: `/leases/${lease.id}/activate` });
  await screen.findByRole('heading', { name: 'Activate lease' });
  return { api, ...view };
}

describe('Activate: an ordinary lease', () => {
  it('shows what will be billed, activates, and says what happened to each invite', async () => {
    const warnings = [
      { code: 'BACKDATED_START', message: 'Only December 2026 was billed now; generate the rest.' },
    ];
    const { api, user } = await open({
      [`POST ${PATH}/activate`]: {
        body: anActivatedLease({
          warnings: warnings as never,
          invites: [
            { tenantId: 't1', name: 'Priya', result: 'SENT' },
            { tenantId: 't2', name: 'Ravi', result: 'SENT' },
            { tenantId: 't3', name: 'Meera', result: 'NOT_SENT' },
            { tenantId: 't4', name: 'Dev', result: 'HAS_ACCOUNT' },
          ],
        }),
      },
    });
    await screen.findByText('Deposit billed now');
    expect(row('Deposit billed now')).toHaveTextContent('₹30,000');
    expect(row('Rent billed now')).toHaveTextContent('₹15,000 for December 2026');
    expect(screen.queryByText('Deposit carried over')).not.toBeInTheDocument();
    // It started in January; the preview is for December.
    expect(screen.getByText(/only this month is billed now/)).toBeVisible();

    await user.click(button());
    expect(
      await screen.findByText(
        "Activated the lease. Emailed an invite to Priya and Ravi. The invite to Meera couldn't be sent: send a new one from their own page.",
      ),
    ).toBeVisible();
    expect(screen.getByText(warnings[0]?.message ?? '')).toBeVisible();
    expect(screen.getByText('Active')).toBeInTheDocument();
    // The preview isn't asked for again once the lease is active.
    expect(api.requests.filter((r) => r.path.endsWith('/activate-preview'))).toHaveLength(1);
    expect(api.requests.find((r) => r.method === 'POST')?.body).toBeUndefined();
  });

  it('a lease that starts later bills no rent yet, and with no deposit none of that either', async () => {
    const none = { requiredPaise: 0, billedPaise: 0 };
    await open(
      {
        [`GET ${PATH}/activate-preview`]: {
          body: anActivatePreview({
            rent: null,
            deposit: { ...anActivatePreview().deposit, ...none },
          }),
        },
      },
      aDraftLease({ startDate: '2027-02-01', endDate: '2027-12-31' }),
    );
    expect(await screen.findByText(/the first month is billed once it starts/)).toBeVisible();
    expect(row('Deposit billed now')).toHaveTextContent('Nothing');
    expect(screen.queryByText(/only this month is billed now/)).not.toBeInTheDocument();
  });

  it.each([
    ['TERM_ENDED', "This lease's term ended on 2026-11-30.", 'Edit the draft', '/edit'],
    ['NO_PRIMARY_TENANT', 'This lease has no primary tenant.', 'Change tenants', '/tenants'],
  ])('%s keeps the page, with the way out', async (code, message, link, path) => {
    const { user } = await open({ [`POST ${PATH}/activate`]: refusal(409, code, message) });
    await screen.findByText('Deposit billed now');
    await user.click(button());
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('link', { name: link })).toHaveAttribute(
      'href',
      `/leases/${LEASE_ID}${path}`,
    );
  });

  it('no answer: says it may have happened, not "try again"', async () => {
    const { user } = await open({ [`POST ${PATH}/activate`]: { networkError: true } });
    await screen.findByText('Deposit billed now');
    await user.click(button());
    expect(await screen.findByText(/couldn't tell if that was saved/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open the lease' })).toBeVisible();
  });

  it('no answer but it had gone through: the preview, asked again, says so', async () => {
    const active = 'This lease is ACTIVE. Only a DRAFT lease can be activated.';
    const { user } = await open({
      [`GET ${PATH}`]: [{ body: { lease: aDraftLease() } }, { body: { lease: aLeaseDetail() } }],
      [`GET ${PATH}/activate-preview`]: [
        { body: anActivatePreview() },
        refusal(409, 'INVALID_STATUS', active),
      ],
      [`POST ${PATH}/activate`]: { networkError: true },
    });
    await screen.findByText('Deposit billed now');
    await user.click(button());
    expect(await screen.findByText(active)).toBeVisible();
    expect(button()).toBeDisabled();
    expect(screen.queryByText('Deposit billed now')).not.toBeInTheDocument();
  });
});

describe('Activate: a renewal', () => {
  const RENEWAL_PATH = `/api/v1/leases/${RENEWAL_ID}`;

  it('shows how the current lease ends and what moves across', async () => {
    const { user } = await open(
      {
        [`GET ${RENEWAL_PATH}/activate-preview`]: {
          body: anActivatePreview({
            previousLease: {
              id: LEASE_ID,
              lastDay: '2026-12-31',
              creditNotes: [
                {
                  invoiceId: 'f1',
                  number: 'INV-2026-000009',
                  month: '2026-12',
                  amountPaise: 48_387,
                  alreadyCreditedPaise: 0,
                  reason: 'Unused days after move-out on 2026-12-30 (1 of 31 days)',
                },
              ],
              newInvoices: [],
              depositInvoiceToClose: {
                id: 'f2',
                number: 'INV-2026-000002',
                unpaidPaise: 1_000_000,
              },
            },
            deposit: {
              carriedOverPaise: 2_000_000,
              requiredPaise: 3_300_000,
              intoDepositPaise: 2_000_000,
              billedPaise: 1_300_000,
              toCreditPaise: 0,
            },
            credit: { carriedOverPaise: 48_387 },
            rent: null,
          }),
        },
        [`POST ${RENEWAL_PATH}/activate`]: {
          body: anActivatedLease({
            lease: aRenewalDraft({ status: 'ACTIVE', allowedActions: [] }),
            invites: [{ tenantId: 't1', name: 'Priya', result: 'HAS_ACCOUNT' }],
            previousLease: {
              id: LEASE_ID,
              moveOut: { creditNotes: [], invoices: [], closedInvoice: null },
            },
            transfer: {
              deposit: anActivatePreview().deposit,
              credit: { carriedOverPaise: 0 },
              topUpInvoice: { id: 'f3', number: 'INV-2026-000010', amountPaise: 1_300_000 },
            },
          }),
        },
      },
      aRenewalDraft(),
    );
    expect(
      await screen.findByRole('heading', { name: 'The current lease ends on 31 Dec 2026' }),
    ).toBeVisible();
    expect(screen.getByText(/Credit note of ₹483.87 on INV-2026-000009/)).toBeVisible();
    expect(screen.getByText(/INV-2026-000002 is closed: the ₹10,000/)).toBeVisible();
    expect(row('Deposit carried over')).toHaveTextContent('₹20,000');
    expect(row('Deposit billed now')).toHaveTextContent('₹13,000');
    expect(row('Credit carried over')).toHaveTextContent('₹483.87');

    await user.click(button());
    expect(
      await screen.findByText(
        'Activated the lease. The lease it renews has ended. Billed ₹13,000 more for the deposit (INV-2026-000010).',
      ),
    ).toBeVisible();
  });

  it('a payment in the way is looked for on the lease it renews, whose deposit it is', async () => {
    const { api, user } = await open(
      {
        [`GET ${RENEWAL_PATH}/activate-preview`]: refusal(409, 'PAYMENT_IN_PROGRESS', 'Paying.'),
        'GET /api/v1/payments': { body: { items: [], nextCursor: null } },
      },
      aRenewalDraft(),
    );
    await user.click(await screen.findByRole('button', { name: 'Check payment' }));
    await screen.findByText('No payment is in progress any more.');
    expect(api.requests.find((r) => r.path === '/api/v1/payments')?.query.leaseId).toBe(LEASE_ID);
  });

  it('a refused preview shows only the reason', async () => {
    const message = "Priya's online payment of ₹500 on INV-1 is in progress.";
    await open(
      { [`GET ${RENEWAL_PATH}/activate-preview`]: refusal(409, 'PAYMENT_IN_PROGRESS', message) },
      aRenewalDraft(),
    );
    expect(await screen.findByText(message)).toBeVisible();
    expect(button()).toBeDisabled();
    expect(screen.queryByText('Deposit billed now')).not.toBeInTheDocument();
  });
});

it('the button waits while the preview is being read again', async () => {
  let answer = () => {};
  let calls = 0;
  const { queryClient } = await open({
    [`GET ${PATH}/activate-preview`]: async () => {
      calls += 1;
      if (calls > 1) {
        await new Promise<void>((resolve) => (answer = resolve));
      }
      return { body: anActivatePreview() };
    },
  });
  await screen.findByText('Deposit billed now');
  expect(button()).toBeEnabled();
  void queryClient.invalidateQueries({ queryKey: ['leases'] });
  await waitFor(() => expect(button()).toBeDisabled());
  answer();
  await waitFor(() => expect(button()).toBeEnabled());
});
