import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { aLeaseDetail, aRenewalDraft, LEASE_ID, RENEWAL_ID } from '@/test/fixtures';
import { mockApi, type Reply } from '@/test/mockApi';
import { expectNotice, fieldOf } from '@/test/queries';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

type Routes = Parameters<typeof mockApi>[0];
const PATH = `/api/v1/leases/${LEASE_ID}`;
const SETTINGS = {
  body: { settings: { timezone: 'Asia/Kolkata', invoiceGenerationDay: 1, invoiceDueDay: 5 } },
};
const dialog = () => screen.getByRole('alertdialog');
const setLastDay = (value: string) =>
  fireEvent.change(screen.getByLabelText('Their last day'), { target: { value } });

afterEach(() => {
  vi.useRealTimers();
});

describe('Record notice', () => {
  async function open(routes: Routes = {}, lease = aLeaseDetail()) {
    const api = mockApi({
      [`GET ${PATH}`]: { body: { lease } },
      'GET /api/v1/settings': SETTINGS,
      ...routes,
    });
    const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}/notice` });
    await screen.findByLabelText('Their last day');
    return { api, ...view };
  }

  it("counts the notice period from the Owner's today", async () => {
    // 1 Jan 2027, 00:30 in India; still 31 December in UTC.
    vi.useFakeTimers({ now: new Date('2026-12-31T19:00:00Z'), toFake: ['Date'] });
    await open();
    expect(
      await screen.findByText(/30 days of notice: 31 Jan 2027 or later\. An earlier day/),
    ).toBeVisible();
  });

  it('says nothing about it when the lease asks for none', async () => {
    await open({}, aLeaseDetail({ noticePeriodDays: 0 }));
    expect(screen.queryByText(/of notice/)).not.toBeInTheDocument();
  });

  it('sends the day, then shows the lease on notice with the warning', async () => {
    const message = 'Move-out on 2027-01-10 is 15 days away; the lease asks for 30 days’ notice.';
    const { api, user } = await open({
      [`POST ${PATH}/notice`]: {
        body: {
          lease: aLeaseDetail({ status: 'NOTICE', moveOutDate: '2027-01-10' }),
          warnings: [{ code: 'NOTICE_SHORTER_THAN_AGREED', message }],
        },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Record notice' }));
    expect(fieldOf('Their last day')).toHaveTextContent('Enter their last day.');
    setLastDay('2027-01-10');
    await user.click(screen.getByRole('button', { name: 'Record notice' }));
    expect(await screen.findByText('On notice')).toBeVisible();
    expectNotice('Recorded the notice. Their last day is 10 Jan 2027.');
    expect(screen.getByText(message)).toBeVisible();
    expect(api.requests.find((r) => r.method === 'POST')?.body).toEqual({
      moveOutDate: '2027-01-10',
    });
  });

  it('a day the server refuses is explained under it', async () => {
    const message = "Move-out date can't be before today (2026-12-26)";
    const { user } = await open({
      [`POST ${PATH}/notice`]: {
        status: 400,
        body: { error: { message: 'Bad', details: [{ path: ['moveOutDate'], message }] } },
      },
    });
    setLastDay('2026-12-01');
    await user.click(screen.getByRole('button', { name: 'Record notice' }));
    await screen.findByText(message);
    expect(fieldOf('Their last day')).toHaveTextContent(message);
  });
});

describe('Withdraw notice and renew, on the lease page', () => {
  async function open(get: Reply | Reply[], routes: Routes = {}) {
    const api = mockApi({ [`GET ${PATH}`]: get, ...routes });
    const view = renderWithApp(<App />, { route: `/leases/${LEASE_ID}` });
    await screen.findByRole('heading', { name: /^Lease of 101/ });
    return { api, ...view };
  }

  it('withdraws the notice and shows the days nobody billed', async () => {
    const message = 'INV-2026-000005 billed December 2026 only to 10 Dec. Raise a charge.';
    const { user } = await open(
      {
        body: {
          lease: aLeaseDetail({
            status: 'NOTICE',
            moveOutDate: '2026-12-30',
            allowedActions: ['WITHDRAW_NOTICE', 'END'],
          }),
        },
      },
      {
        [`POST ${PATH}/withdraw-notice`]: {
          body: { lease: aLeaseDetail(), warnings: [{ code: 'MONTH_BILLED_SHORT', message }] },
        },
      },
    );
    await user.click(screen.getByRole('button', { name: 'Withdraw notice' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Withdraw notice' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByText('Active')).toBeVisible();
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Withdraw notice' })).not.toBeInTheDocument();
  });

  it('renews into a draft, and opens it', async () => {
    const { user } = await open(
      { body: { lease: aLeaseDetail() } },
      {
        [`POST ${PATH}/renew`]: { status: 201, body: { lease: aRenewalDraft(), warnings: [] } },
        [`GET /api/v1/leases/${RENEWAL_ID}`]: { body: { lease: aRenewalDraft() } },
      },
    );
    await user.click(screen.getByRole('button', { name: 'Renew' }));
    expect(dialog()).toHaveTextContent('the day after this lease’s last day'.replace('’', "'"));
    expect(dialog()).toHaveTextContent('(31 Dec 2026)');
    await user.click(within(dialog()).getByRole('button', { name: 'Make the draft' }));
    expect(await screen.findByText(/^1 Jan 2027 – 31 Dec 2027/)).toBeVisible();
    expectNotice('Made the renewal draft. Check its dates, rent and deposit.');
    expect(screen.getByRole('link', { name: 'Activate' })).toBeVisible();
  });

  it('with a renewal draft already there, links to it instead of offering another', async () => {
    await open({
      body: {
        lease: aLeaseDetail({
          renewedBy: { id: RENEWAL_ID, status: 'DRAFT', startDate: '2027-01-01' },
        }),
      },
    });
    expect(screen.queryByRole('button', { name: 'Renew' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'lease from 1 Jan 2027' })).toHaveAttribute(
      'href',
      `/leases/${RENEWAL_ID}`,
    );
  });

  it('a renewal made in another tab: the refusal, and the page catches up', async () => {
    const message = 'This lease already has a renewal draft.';
    const { user } = await open(
      [
        { body: { lease: aLeaseDetail() } },
        {
          body: {
            lease: aLeaseDetail({
              renewedBy: { id: RENEWAL_ID, status: 'DRAFT', startDate: '2027-01-01' },
            }),
          },
        },
      ],
      { [`POST ${PATH}/renew`]: refusal(409, 'ALREADY_RENEWED', message) },
    );
    await user.click(screen.getByRole('button', { name: 'Renew' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Make the draft' }));
    expect(await within(dialog()).findByText(message)).toBeVisible();
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('link', { name: 'lease from 1 Jan 2027' })).toBeVisible();
  });

  it.each([
    ['too early', {}, /can be activated from 1 Dec 2026/],
    ['of an ended lease', { status: 'ENDED' as const }, /has already ended.*Cancel it/],
  ])('a renewal %s says why it has no Activate button', async (_case, previous, text) => {
    const draft = aRenewalDraft({ id: LEASE_ID, allowedActions: ['UPDATE', 'CANCEL'] });
    const previousLease = draft.previousLease && { ...draft.previousLease, ...previous };
    await open({ body: { lease: { ...draft, previousLease } } });
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Activate' })).not.toBeInTheDocument();
  });
});
