import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { createUser } from '../../test/authHelpers.js';
import { addCredit, addInvoice, invoiceNumber } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readCreditBalance } from './credit.balance.js';

// Piece 24: GET /leases/:id/credit, the balance and the statement.

// The real function wrapped in vi.fn, so the race can pause a request right after it.
vi.mock('./credit.balance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./credit.balance.js')>();
  return { ...actual, readCreditBalance: vi.fn(actual.readCreditBalance) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, 2);
  const leaseId = await addLeaseWithRoster(flats[0]!, 'ACTIVE', []);
  return { owner, flats, leaseId };
}

// Three actions, five ledger rows: +5,000 carried over; a ₹2,000 credit note on a paid
// invoice (+2,000), which then pays a ₹10,000 one (−7,000); a ₹3,000 credit note on that
// one (+3,000), which pays the rest of it (−3,000).
async function history(owner: string, leaseId: string) {
  await addCredit(leaseId, 500_000);
  const paid = await addInvoice(leaseId, 901, { status: 'PAID' });
  const open = await addInvoice(leaseId, 902);
  const note = (id: string, amountPaise: number, reason: string) =>
    api(owner).post(`/invoices/${id}/credit-notes`, { amountPaise, reason });
  expect((await note(paid, 200_000, 'Billed twice')).status).toBe(201);
  expect((await note(open, 300_000, 'Lift broken')).status).toBe(201);
  return { paid, open };
}

describe('GET /leases/:id/credit', () => {
  it('lists the statement newest first, each row with the balance after it', async () => {
    const { owner, flats, leaseId } = await setup();
    const { paid, open } = await history(owner, leaseId);
    await addCredit(await addLeaseWithRoster(flats[1]!, 'ACTIVE', []), 999); // not this lease's

    const res = await api(owner).get(`/leases/${leaseId}/credit`);
    expect(res.status).toBe(200);
    const openInvoice = { id: open, number: invoiceNumber(902) };
    const common = {
      id: expect.any(String),
      occurredOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      createdAt: expect.any(String),
      refund: null, // refunds: piece 27c's tests
      reversedById: null,
      allowedActions: [],
    };
    const creditPayment = { id: expect.any(String), method: 'CREDIT' };
    expect(res.body).toEqual({
      balancePaise: 0,
      nextCursor: null,
      items: [
        {
          ...common,
          type: 'APPLIED',
          amountPaise: -300_000,
          balanceAfterPaise: 0,
          reason: null,
          creditNoteNumber: null,
          invoice: openInvoice,
          payment: creditPayment,
        },
        {
          ...common,
          type: 'CREDIT_NOTE',
          amountPaise: 300_000,
          balanceAfterPaise: 300_000,
          reason: 'Lift broken',
          creditNoteNumber: expect.stringMatching(/^CN-\d{4}-000002$/),
          invoice: openInvoice,
          payment: null,
        },
        {
          ...common,
          type: 'APPLIED',
          amountPaise: -700_000,
          balanceAfterPaise: 0,
          reason: null,
          creditNoteNumber: null,
          invoice: openInvoice,
          payment: creditPayment,
        },
        {
          ...common,
          type: 'CREDIT_NOTE',
          amountPaise: 200_000,
          balanceAfterPaise: 700_000,
          reason: 'Billed twice',
          creditNoteNumber: expect.stringMatching(/^CN-\d{4}-000001$/),
          invoice: { id: paid, number: invoiceNumber(901) },
          payment: null,
        },
        {
          ...common,
          type: 'TRANSFER_IN',
          amountPaise: 500_000,
          balanceAfterPaise: 500_000,
          reason: null,
          creditNoteNumber: null,
          invoice: null,
          payment: null,
        },
      ],
    });
  });

  it('pages without losing the running balance', async () => {
    const { owner, leaseId } = await setup();
    await history(owner, leaseId);
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? 'limit=2' : `limit=2&cursor=${cursor}`;
      const res = await api(owner).get(`/leases/${leaseId}/credit?${query}`);
      expect(res.status).toBe(200);
      seen.push(
        ...(res.body.items as { balanceAfterPaise: number }[]).map((row) => row.balanceAfterPaise),
      );
      cursor = res.body.nextCursor as string | null;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toEqual([0, 300_000, 0, 700_000, 500_000]);
  });

  it('is empty for a lease without credit; 404, 400, 403 and 401 as elsewhere', async () => {
    const { owner, leaseId } = await setup();
    const path = `/leases/${leaseId}/credit`;
    expect((await api(owner).get(path)).body).toEqual({
      balancePaise: 0,
      items: [],
      nextCursor: null,
    });
    expect((await api(owner).get(`/leases/${randomUUID()}/credit`)).status).toBe(404);
    expect((await api(owner).get('/leases/nope/credit')).status).toBe(404);
    expect((await api(owner).get(`${path}?limit=0`)).status).toBe(400);
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await api(tenantToken).get(path)).status).toBe(403);
    expect((await request(app).get(`/api/v1${path}`)).status).toBe(401);
  });

  // Run 10× on the real code and 10× with READ COMMITTED (all fail) while building piece 24.
  it('R-snap: a credit note landing between the reads can`t unbalance the page', async () => {
    const { owner, leaseId } = await setup();
    await addCredit(leaseId, 500_000);
    const paid = await addInvoice(leaseId, 901, { status: 'PAID' }); // so the credit stays
    const real = await vi.importActual<typeof import('./credit.balance.js')>('./credit.balance.js');
    const balanceRead = pauseAfter(vi.mocked(readCreditBalance), real.readCreditBalance);

    const statement = track(api(owner).get(`/leases/${leaseId}/credit`));
    await balanceRead;
    const note = await api(owner).post(`/invoices/${paid}/credit-notes`, {
      amountPaise: 200_000,
      reason: 'Billed twice',
    });
    expect(note.status).toBe(201);
    expect(statement.isDone()).toBe(false); // committed before the statement read its rows

    const { body } = await statement.promise;
    // Oldest to newest, the rows add up from 0 to each balance shown, and to the total.
    let running = 0;
    for (const row of (
      body.items as { amountPaise: number; balanceAfterPaise: number }[]
    ).toReversed()) {
      running += row.amountPaise;
      expect(row.balanceAfterPaise).toBe(running);
    }
    expect(body.balancePaise).toBe(running);
    // The snapshot is the moment of the first read: before the credit note.
    expect(body).toMatchObject({ balancePaise: 500_000, items: [{ type: 'TRANSFER_IN' }] });

    const after = await api(owner).get(`/leases/${leaseId}/credit`);
    expect(after.body).toMatchObject({
      balancePaise: 700_000,
      items: [{ type: 'CREDIT_NOTE', balanceAfterPaise: 700_000 }, { type: 'TRANSFER_IN' }],
    });
  });
});
