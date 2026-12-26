import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import {
  aLeaseDetail,
  anEndedLease,
  anEndPreview,
  anInvoice,
  anInvoiceDetail,
  INVOICE_ID,
  LEASE_ID,
} from '@/test/fixtures';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';

type Routes = Parameters<typeof mockApi>[0];
const LEASE = `/api/v1/leases/${LEASE_ID}`;
const rent = (month: string, status: 'PAID' | 'VOID' = 'PAID') =>
  anInvoice({ id: `inv-${month}`, number: `INV-${month}`, periodStart: `${month}-01`, status });

beforeEach(() => {
  // Only the clock is fixed; timers stay real, so typing and waiting work as usual.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-10T06:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

async function open(page: string, routes: Routes = {}, lease = aLeaseDetail()) {
  const api = mockApi({
    [`GET ${LEASE}`]: { body: { lease } },
    'GET /api/v1/settings': { body: { settings: { timezone: 'Asia/Kolkata' } } },
    [`GET /api/v1/invoices/${INVOICE_ID}`]: { body: { invoice: anInvoiceDetail() } },
    ...routes,
  });
  const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/${page}` });
  await screen.findByRole('link', { name: /^Flat 101/ });
  const posts = () => api.requests.filter((r) => r.method === 'POST');
  return { api, posts, ...view };
}

describe('Generate rent', () => {
  const billed = (...items: ReturnType<typeof rent>[]) => ({
    'GET /api/v1/invoices': { body: { items, nextCursor: null } },
  });

  it('offers the months with no invoice, oldest first, and bills the chosen one', async () => {
    const { posts, user } = await open('rent', {
      ...billed(rent('2026-01')),
      'POST /api/v1/invoices/generate': {
        status: 201,
        body: { invoice: anInvoiceDetail(), created: true, warnings: [] },
      },
    });
    const select = await screen.findByLabelText('Month with no rent invoice');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['February 2026', 'March 2026', 'April 2026']);
    expect(screen.getByRole('button', { name: 'Bill February 2026' })).toBeEnabled();
    await user.selectOptions(select, 'March 2026');
    await user.dblClick(screen.getByRole('button', { name: 'Bill March 2026' }));
    expect(await screen.findByText('Billed ₹15,000 of rent for December 2026.')).toBeVisible();
    expect(posts().map((r) => r.body)).toEqual([{ leaseId: LEASE_ID, month: '2026-03' }]);
    expect(screen.getByRole('heading', { name: 'INV-2026-000001' })).toBeVisible();
  });

  it('a waived month is not offered, and points to a charge', async () => {
    await open('rent', billed(rent('2026-01'), rent('2026-02', 'VOID'), rent('2026-03')));
    const select = await screen.findByLabelText('Month with no rent invoice');
    expect(within(select).getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('listitem')).toHaveTextContent('February 2026 (INV-2026-02)');
    expect(screen.getByRole('link', { name: 'raise a charge' })).toHaveAttribute(
      'href',
      `/leases/${LEASE_ID}/charge`,
    );
  });

  it('says so when every month is billed', async () => {
    await open('rent', billed(rent('2026-01'), rent('2026-02'), rent('2026-03'), rent('2026-04')));
    expect(await screen.findByText(/Every month so far has its rent invoice/)).toBeVisible();
  });

  it('after no answer, pressing again is safe: the month is billed once', async () => {
    const { posts, user } = await open('rent', {
      ...billed(),
      'POST /api/v1/invoices/generate': [
        { networkError: true },
        { body: { invoice: anInvoiceDetail(), created: false, warnings: [] } },
      ],
    });
    await user.click(await screen.findByRole('button', { name: 'Bill January 2026' }));
    expect(await screen.findByText(/a month is only ever billed once/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Bill January 2026' }));
    expect(await screen.findByText(/nothing new was billed/)).toBeVisible();
    expect(posts()).toHaveLength(2);
  });

  it("shows the server's refusal of a month", async () => {
    const { user } = await open('rent', {
      ...billed(),
      'POST /api/v1/invoices/generate': {
        status: 400,
        body: { error: { message: 'Bad', details: [{ path: ['month'], message: 'Too early' }] } },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Bill January 2026' }));
    expect(await screen.findByText('Too early')).toBeVisible();
  });
});

describe('Raise a charge', () => {
  const total = () => screen.getByText('Total:').textContent;

  it('adds the lines up as they are typed, and sends them in paise', async () => {
    const { posts, user } = await open('charge', {
      'POST /api/v1/invoices': {
        status: 201,
        body: { invoice: anInvoiceDetail({ type: 'CHARGE', totalPaise: 250_050 }) },
      },
    });
    await user.type(screen.getByLabelText('What it is for'), 'Broken window');
    await user.type(screen.getByLabelText('Amount'), '2,000.50');
    expect(total()).toBe('Total: ₹2,000.50');
    await user.click(screen.getByRole('button', { name: 'Add a line' }));
    await user.type(screen.getByLabelText('What it is for, line 2'), 'Power, March');
    await user.selectOptions(screen.getByLabelText('Kind, line 2'), 'Electricity, water or gas');
    await user.type(screen.getByLabelText('Amount, line 2'), '500');
    expect(total()).toBe('Total: ₹2,500.50');
    await user.dblClick(screen.getByRole('button', { name: 'Raise the charge' }));
    expect(await screen.findByText('Raised a charge of ₹2,500.50.')).toBeVisible();
    expect(posts().map((r) => r.body)).toEqual([
      {
        leaseId: LEASE_ID,
        lines: [
          { kind: 'OTHER', description: 'Broken window', amountPaise: 200_050 },
          { kind: 'UTILITY', description: 'Power, March', amountPaise: 50_000 },
        ],
      },
    ]);
  });

  it('removing the first line keeps the second as it was', async () => {
    const { user } = await open('charge');
    await user.type(screen.getByLabelText('What it is for'), 'First');
    await user.click(screen.getByRole('button', { name: 'Add a line' }));
    await user.type(screen.getByLabelText('What it is for, line 2'), 'Second');
    await user.type(screen.getByLabelText('Amount, line 2'), '7');
    await user.click(screen.getByRole('button', { name: 'Remove line 1' }));
    expect(screen.getByLabelText('What it is for')).toHaveValue('Second');
    expect(total()).toBe('Total: ₹7');
  });

  it('after no answer it stays off until the Owner has looked', async () => {
    const { posts, user } = await open('charge', {
      'POST /api/v1/invoices': [{ status: 500, body: { error: { message: 'Oops' } } }],
    });
    await user.type(screen.getByLabelText('What it is for'), 'Paint');
    await user.type(screen.getByLabelText('Amount'), '100');
    await user.click(screen.getByRole('button', { name: 'Raise the charge' }));
    expect(await screen.findByText(/sending it again could bill it twice/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Raise the charge' })).toBeDisabled();
    expect(screen.getByRole('link', { name: "Look at the lease's invoices" })).toHaveAttribute(
      'href',
      `/invoices?leaseId=${LEASE_ID}`,
    );
    expect(posts()).toHaveLength(1);
  });

  it('puts messages about a line under it, and about them all below', async () => {
    const { user } = await open('charge', {
      'POST /api/v1/invoices': {
        status: 400,
        body: {
          error: {
            message: 'Bad',
            details: [
              { path: ['lines', 0, 'description'], message: 'Too vague' },
              { path: ['lines'], message: 'Too much together' },
              { path: ['leaseId'], message: 'Not now' },
            ],
          },
        },
      },
    });
    await user.type(screen.getByLabelText('What it is for'), 'x');
    await user.type(screen.getByLabelText('Amount'), '1');
    await user.click(screen.getByRole('button', { name: 'Raise the charge' }));
    expect(await screen.findByText('Not now')).toBeVisible();
    expect(screen.getByText('Too vague')).toBeVisible();
  });
});

describe("the ways forward that group B's warnings point to", () => {
  const links = (name: string) =>
    screen.queryAllByRole('link', { name }).map((a) => a.getAttribute('href'));

  it('the lease page has both buttons, when the server allows them', async () => {
    mockApi({ [`GET ${LEASE}`]: { body: { lease: aLeaseDetail() } } });
    renderWithApp(<App />, { route: `/leases/${LEASE_ID}` });
    await screen.findByRole('heading', { name: /^Lease of 101/ });
    expect(links('Generate rent')).toEqual([`/leases/${LEASE_ID}/rent`]);
    expect(links('Raise a charge')).toEqual([`/leases/${LEASE_ID}/charge`]);
  });

  it('months never billed, seen after ending the lease, lead to a page that bills them', async () => {
    const ended = anEndedLease({
      warnings: [{ code: 'UNBILLED_MONTHS', message: 'March 2026 was never billed.' }],
    });
    ended.lease.allowedActions = ['GENERATE_RENT', 'RAISE_CHARGE'];
    ended.lease.moveOutDate = '2026-04-09';
    const { user } = await open('end', {
      [`GET ${LEASE}`]: [
        { body: { lease: aLeaseDetail({ status: 'NOTICE', moveOutDate: '2026-04-09' }) } },
        { body: { lease: ended.lease } },
      ],
      [`GET ${LEASE}/end-preview`]: { body: anEndPreview() },
      [`POST ${LEASE}/end`]: { body: ended },
      'GET /api/v1/invoices': {
        body: { items: ['2026-01', '2026-02', '2026-04'].map((m) => rent(m)), nextCursor: null },
      },
    });
    await user.click(await screen.findByRole('button', { name: /^End the lease on/ }));
    await waitFor(() => expect(screen.queryByText(/March 2026 was never/)).toBeVisible());
    const notice = screen.getByText(/March 2026 was never/).closest('li') as HTMLElement;
    await user.click(within(notice).getByRole('link', { name: 'Generate rent' }));
    expect(await screen.findByRole('button', { name: 'Bill March 2026' })).toBeEnabled();
  });

  it("isn't offered when the server refuses it", async () => {
    await open('rent', {}, aLeaseDetail({ allowedActions: [] }));
    expect(screen.getByText(/isn't possible for this lease/)).toBeVisible();
  });
});
