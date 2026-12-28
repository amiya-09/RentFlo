import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MyCreditEntry, MyDeposit, MyDepositEntry, MyRefund } from '@/api/myStatements';
import App from '@/App';
import { saveFile } from '@/lib/saveFile';
import { mockApi } from '@/test/mockApi';
import {
  MY_LEASE_ID,
  MY_PAYMENT_ID,
  myInvoice,
  myLease,
  myLeaseDetail,
  myPayment,
  page,
} from '@/test/portalFixtures';
import { TEST_TENANT, renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';
import { creditEntryText, depositEntryText, depositText, refundNote } from './statementText';

vi.mock('@/lib/saveFile', () => ({ saveFile: vi.fn() }));

const ME = '/api/v1/me';
const DEPOSIT = `GET ${ME}/leases/${MY_LEASE_ID}/deposit`;
const CREDIT = `GET ${ME}/leases/${MY_LEASE_ID}/credit`;
const PAYMENTS = `GET ${ME}/payments`;

const { flat, floor, building, lease } = myInvoice();
const rohan = { name: 'Rohan Mehta', isMe: false };
const me = { name: 'Priya Sharma', isMe: true };

const paid = { id: MY_PAYMENT_ID, method: 'RAZORPAY', receiptNumber: 'RCT-1', payer: me } as const;
const used = {
  id: 'i9',
  number: 'INV-2026-000031',
  type: 'CHARGE',
  description: 'Repainting the bedroom',
  earlierLease: false,
} as const;
const refund: MyRefund = {
  number: 'RFD-2026-000003',
  method: 'UPI',
  reference: '412345678901',
  payee: me,
  undone: false,
};

function depositEntry(overrides: Partial<MyDepositEntry> = {}): MyDepositEntry {
  return {
    id: 'd1',
    type: 'COLLECTION',
    amountPaise: 5_000_000,
    balanceAfterPaise: 5_000_000,
    occurredOn: '2026-03-15',
    payment: null,
    invoice: null,
    refund: null,
    fromLease: null,
    toLease: null,
    ...overrides,
  };
}

function creditEntry(overrides: Partial<MyCreditEntry> = {}): MyCreditEntry {
  return {
    id: 'c1',
    type: 'OVERPAYMENT',
    amountPaise: 50_000,
    balanceAfterPaise: 50_000,
    occurredOn: '2026-12-04',
    reason: null,
    creditNoteNumber: null,
    invoice: { id: 'i1', number: 'INV-2026-000012', type: 'RENT' },
    payment: null,
    refund: null,
    ...overrides,
  };
}

function aDeposit(overrides: Partial<MyDeposit> = {}): MyDeposit {
  return {
    status: 'HELD',
    requiredPaise: 5_000_000,
    balancePaise: 5_000_000,
    toCollectPaise: 0,
    unpaidInvoices: [],
    creditBalancePaise: 0,
    settledAt: null,
    outcome: null,
    statement: [],
    flat,
    floor,
    building,
    lease,
    ...overrides,
  };
}

function open(route: string, routes: Parameters<typeof mockApi>[0]) {
  const api = mockApi({ [`GET ${ME}/leases`]: page([myLease()]), ...routes });
  return { api, ...renderWithApp(<App />, { route, auth: { user: TEST_TENANT } }) };
}

describe('the words of a deposit statement', () => {
  it.each([
    [{ payment: { ...paid } }, 'Paid by you'],
    [{ payment: { ...paid, payer: rohan } }, 'Paid by Rohan Mehta'],
    [{ payment: { ...paid, method: 'CREDIT', payer: null } }, 'Paid from credit'],
    [{ type: 'TRANSFER_IN' }, 'Carried over from the previous lease'],
    [{ type: 'CREDIT_TRANSFER' }, 'Unused credit added'],
    [{ type: 'DEDUCTION', invoice: used }, 'Used for INV-2026-000031: Repainting the bedroom'],
    [
      { type: 'DEDUCTION', invoice: { ...used, id: null, number: null, type: 'RENT' } },
      'Used for rent on an earlier lease',
    ],
    [
      { type: 'DEDUCTION_REVERSAL', invoice: { ...used, description: null } },
      'Used for INV-2026-000031: undone',
    ],
    [{ type: 'REFUND', refund }, 'Paid back to you'],
    [
      { type: 'REFUND_REVERSAL', refund: { ...refund, payee: rohan } },
      'Paid back to Rohan Mehta: undone',
    ],
    [{ type: 'TRANSFER_OUT' }, 'Moved to the renewal'],
    [{ type: 'REVERSAL', payment: { ...paid } }, 'Paid by you: undone'],
    [{ type: 'CREDIT_RETURN' }, 'Credit moved back'],
    [{ type: 'RELEASE' }, 'Deposit lowered, moved to credit'],
  ] as const)('%# → %s', (overrides, text) => {
    expect(depositEntryText(depositEntry(overrides))).toBe(text);
  });

  it('where the deposit stands', () => {
    expect(depositText(aDeposit({ status: 'PENDING', toCollectPaise: 2_000_000 }))).toBe(
      '₹20,000 of ₹50,000 is still to pay.',
    );
    expect(depositText(aDeposit())).toMatch(/^Held by the Owner/);
    expect(depositText(aDeposit({ status: 'IN_SETTLEMENT' }))).toMatch(/^Being settled/);
    expect(depositText(aDeposit({ status: 'SETTLED', outcome: 'FULLY_REFUNDED' }))).toBe(
      'Settled. All of it was paid back.',
    );
  });
});

describe('the words of a credit statement', () => {
  it.each([
    [{}, 'Paid more than the bill on INV-2026-000012'],
    [
      { type: 'CREDIT_NOTE', reason: 'No water for a day' },
      'Reduction on INV-2026-000012: No water for a day',
    ],
    [{ type: 'APPLIED' }, 'Used on INV-2026-000012'],
    [{ type: 'APPLIED_REVERSAL' }, 'Used on INV-2026-000012: undone'],
    [{ type: 'TRANSFER_IN', invoice: null, reason: 'From the old lease' }, 'From the old lease'],
    [{ type: 'SETTLEMENT_TRANSFER', invoice: null }, 'Moved to your deposit'],
    [
      { type: 'REFUND', invoice: null, refund: { ...refund, payee: rohan } },
      'Paid back to Rohan Mehta',
    ],
    [{ type: 'DEPOSIT_RELEASE', invoice: null }, 'From your deposit'],
  ] as const)('%# → %s', (overrides, text) => {
    expect(creditEntryText(creditEntry(overrides))).toBe(text);
  });

  it('a refund: how it was paid, and how far it got', () => {
    expect(refundNote(refund)).toBe('RFD-2026-000003, by UPI. Reference: 412345678901');
    const online = { ...refund, method: 'RAZORPAY', reference: null } as const;
    expect(refundNote({ ...online, razorpay: { state: 'ON_ITS_WAY' } })).toBe(
      "RFD-2026-000003, by Razorpay. It's on its way.",
    );
    expect(refundNote({ ...online, razorpay: { state: 'FAILED' } })).toMatch(/couldn't be sent/);
    expect(refundNote(null)).toBeNull();
  });
});

describe('the deposit page', () => {
  it('shows what is held and to pay, and the statement in the order it was recorded', async () => {
    open(`/my/leases/${MY_LEASE_ID}/deposit`, {
      [DEPOSIT]: {
        body: {
          deposit: aDeposit({
            status: 'PENDING',
            balancePaise: 3_000_000,
            toCollectPaise: 2_000_000,
            unpaidInvoices: [{ id: 'i7', number: 'INV-2026-000007', balancePaise: 2_000_000 }],
            statement: [
              depositEntry({ occurredOn: '2026-04-10', amountPaise: 2_000_000, payment: paid }),
              // Entered later, for an earlier day: it stays second.
              depositEntry({
                id: 'd2',
                type: 'DEDUCTION',
                occurredOn: '2026-04-01',
                amountPaise: -500_000,
                balanceAfterPaise: 1_500_000,
                invoice: used,
              }),
            ],
          }),
        },
      },
    });
    expect(await screen.findByText('₹20,000 of ₹50,000 is still to pay.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Pay INV-2026-000007' })).toHaveAttribute(
      'href',
      '/my/invoices/i7',
    );
    const rows = within(screen.getByRole('list', { name: 'Deposit statement' })).getAllByRole(
      'listitem',
    );
    expect(rows[0]).toHaveTextContent(/Paid by you.*10 Apr 2026.*\+₹20,000/);
    expect(rows[0]).toHaveTextContent('Download receipt');
    expect(rows[1]).toHaveTextContent(
      /Used for INV-2026-000031.*1 Apr 2026.*−₹5,000.*₹15,000 left/,
    );
    expect(screen.getByRole('link', { name: 'See INV-2026-000031' })).toBeVisible();
  });

  it('no deposit, and not theirs', async () => {
    const view = open(`/my/leases/${MY_LEASE_ID}/deposit`, {
      [DEPOSIT]: { body: { deposit: null } },
    });
    expect(await screen.findByText('This lease has no deposit.')).toBeVisible();
    view.unmount();
    open(`/my/leases/${MY_LEASE_ID}/deposit`, { [DEPOSIT]: refusal(404, 'NOT_FOUND') });
    expect(await screen.findByRole('heading', { name: 'Deposit not found' })).toBeVisible();
  });
});

describe('the credit page', () => {
  it('shows the balance and more of the statement on demand', async () => {
    const { api, user } = open(`/my/leases/${MY_LEASE_ID}/credit`, {
      [CREDIT]: [
        { body: { balancePaise: 20_000, items: [creditEntry()], nextCursor: 'c1' } },
        {
          body: {
            balancePaise: 20_000,
            items: [creditEntry({ id: 'c0', type: 'APPLIED', amountPaise: -30_000 })],
            nextCursor: null,
          },
        },
      ],
    });
    expect(await screen.findByText('₹200')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Used on INV-2026-000012')).toBeVisible();
    expect(screen.getByText('−₹300')).toBeVisible();
    expect(api.requests.filter((r) => r.path.endsWith('/credit'))).toHaveLength(2);
  });
});

describe('payments', () => {
  const listed = (overrides = {}) => ({
    ...myPayment(overrides),
    invoice: { id: 'i1', number: 'INV-2026-000012', type: 'RENT', status: 'PAID' } as const,
    lease,
    flat,
    floor,
    building,
  });

  it('everybody’s or mine, each with what it was for and its receipt', async () => {
    const { api, user } = open('/my/payments', {
      [PAYMENTS]: page([
        listed(),
        listed({
          id: 'p2',
          status: 'REVERSED',
          reversedAt: '2026-12-05T10:00:00.000Z',
          payer: rohan,
          receiptNumber: 'RCT-2026-000008',
        }),
        listed({ id: 'p3', status: 'FAILED', receiptNumber: null, failureReason: 'Card declined' }),
      ]),
      [`${PAYMENTS}/p2/receipt`]: { text: '%PDF' },
    });
    expect(await screen.findAllByRole('listitem')).toHaveLength(3);
    expect(screen.getAllByRole('link', { name: 'INV-2026-000012' })).toHaveLength(3);
    expect(screen.getByText('Not completed')).toBeVisible();
    expect(screen.queryByText(/failed/i)).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Download receipt/ })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Download receipt (reversed)' }));
    await waitFor(() =>
      expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'RCT-2026-000008.pdf'),
    );

    await user.click(screen.getByRole('link', { name: 'Mine' }));
    await waitFor(() => expect(api.requests.at(-1)?.query).toEqual({ mine: 'true' }));
  });

  it('the last three are on Home', async () => {
    const { api } = open('/my', {
      [`GET ${ME}/invoices`]: page([]),
      [PAYMENTS]: page([listed()], 'more'),
    });
    expect(await screen.findByRole('link', { name: 'All payments' })).toHaveAttribute(
      'href',
      '/my/payments',
    );
    expect(api.requests.find((r) => r.path.endsWith('/payments'))?.query).toEqual({ limit: '3' });
  });

  it("a lease's page leads to its deposit and credit", async () => {
    open(`/my/leases/${MY_LEASE_ID}`, {
      [`GET ${ME}/leases/${MY_LEASE_ID}`]: { body: { lease: myLeaseDetail() } },
    });
    expect(await screen.findByRole('link', { name: 'Deposit' })).toHaveAttribute(
      'href',
      `/my/leases/${MY_LEASE_ID}/deposit`,
    );
    expect(screen.getByRole('link', { name: 'Credit' })).toHaveAttribute(
      'href',
      `/my/leases/${MY_LEASE_ID}/credit`,
    );
  });
});
