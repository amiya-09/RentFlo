import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RazorpayRefundState } from '../../../generated/prisma/enums.js';
import { ACTIVATED_AT, DEPOSIT, endRenewal, renewedLease } from '../../test/chainHelpers.js';
import { capture } from '../../test/onlinePaymentHelpers.js';
import { addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { countStatements, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import {
  captureProblemRefund,
  creditRefund,
  depositRefund,
  finish,
  onlineLease,
  throughRazorpay,
} from '../../test/razorpayRefundHelpers.js';

// Piece 50: GET /razorpay-refunds, every refund through Razorpay in one list. NOW is 12:00 on
// 17 Dec in India.

const NOW = new Date('2026-12-17T06:30:00.000Z');
const REASON = 'Your account does not have enough balance to carry out the refund operation.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function list(token: string, query = '') {
  const res = await api(token).get(`/razorpay-refunds${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { items: Record<string, unknown>[]; nextCursor: string | null };
}

// Moves a refund to `state` the way the app does.
async function moveTo(id: string, state: RazorpayRefundState): Promise<void> {
  if (state === 'REQUESTED') {
    return;
  }
  const razorpayRefundId = `rfnd_${id.slice(-12)}`;
  if (state === 'FAILED') {
    await finish(id, { status: 'failed', razorpayRefundId, reason: REASON });
    return;
  }
  const status = state === 'PENDING' ? 'pending' : 'processed';
  await finish(id, { status, razorpayRefundId });
}

describe('GET /razorpay-refunds: what a row says', () => {
  it("a deposit's refund: its number, payee, deposit, flat, and Check", async () => {
    const { s, id } = await depositRefund();
    const depositId = await s.depositId();
    const lease = await s.lease();
    const { items, nextCursor } = await list(s.owner);
    expect(nextCursor).toBeNull();
    expect(items).toEqual([
      {
        id,
        state: 'REQUESTED',
        razorpayRefundId: null,
        failureReason: null,
        returnedAsCredit: false,
        kind: 'DEPOSIT',
        number: 'RFD-2026-000001',
        amountPaise: 1_000_000,
        requestedAt: NOW.toISOString(),
        processedAt: null,
        failedAt: null,
        payee: { id: s.priya, name: 'Priya Sharma' },
        depositId,
        lease: { id: s.leaseId },
        flat: { id: lease.flat.id, number: '101' },
        building: { id: lease.building.id, name: 'Sunrise Apartments' },
        invoice: { id: s.december, number: 'INV-2026-000912' },
        allowedActions: ['CHECK'],
      },
    ]);
  });

  it("a lease credit's refund has no deposit; a capture problem's has no number", async () => {
    const { s, id } = await creditRefund();
    const other = await addInvoice(s.leaseId, 950, { totalPaise: 500_000 });
    const problem = await captureProblemRefund(other, 500_000);
    const { items } = await list(s.owner);
    // Newest first.
    expect(items).toMatchObject([
      {
        id: problem.refundId,
        kind: 'CAPTURE_PROBLEM',
        number: null,
        amountPaise: 400_000, // what Razorpay captured, not what was owed
        payee: { id: s.priya, name: 'Priya Sharma' }, // who paid it
        depositId: null,
        lease: { id: s.leaseId },
        invoice: { id: other },
      },
      {
        id,
        kind: 'CREDIT',
        number: 'RFD-2026-000002',
        amountPaise: 300_000,
        payee: { id: s.priya, name: 'Priya Sharma' },
        depositId: null,
        lease: { id: s.leaseId },
        invoice: { id: s.december },
      },
    ]);
  });

  it("a renewal's deposit refunded through the old lease's payment is on the renewal", async () => {
    vi.setSystemTime(ACTIVATED_AT);
    const chain = await renewedLease();
    const sourceId = await addPendingPayment(chain.november, 1_000_000, chain.priya);
    expect((await capture(sourceId)).outcome).toBe('APPLIED');
    await chain.activate();
    const end = await endRenewal(chain);
    const res = await end.refund(DEPOSIT / 6);
    await throughRazorpay('DEPOSIT', res, sourceId);
    const { items } = await list(chain.owner);
    expect(items).toMatchObject([
      {
        depositId: end.depositId,
        lease: { id: chain.renewalId }, // not oldId, whose rent the payment was for
        invoice: { id: chain.november },
      },
    ]);
  });
});

describe('GET /razorpay-refunds?unfinished=', () => {
  it.each<[RazorpayRefundState, boolean]>([
    ['REQUESTED', true],
    ['PENDING', true],
    ['PROCESSED', false],
    ['FAILED', false],
  ])('%s: unfinished %s, with Check only then', async (state, unfinished) => {
    const { s, id } = await depositRefund();
    await moveTo(id, state);
    const { items } = await list(s.owner, `?unfinished=${unfinished}`);
    expect(items).toMatchObject([{ id, state, allowedActions: unfinished ? ['CHECK'] : [] }]);
    expect((await list(s.owner, `?unfinished=${!unfinished}`)).items).toEqual([]);
    expect((await list(s.owner)).items).toHaveLength(1);
  });

  it('says why it failed', async () => {
    const { s, id } = await depositRefund();
    await moveTo(id, 'FAILED');
    expect((await list(s.owner)).items[0]).toMatchObject({
      processedAt: null,
      failedAt: NOW.toISOString(),
      failureReason: REASON,
    });
  });

  it('says when it was sent', async () => {
    const { s, id } = await depositRefund();
    await moveTo(id, 'PROCESSED');
    expect((await list(s.owner)).items[0]).toMatchObject({
      processedAt: NOW.toISOString(),
      failedAt: null,
      razorpayRefundId: `rfnd_${id.slice(-12)}`,
    });
  });

  it('pages one at a time, newest first, with no query per row', async () => {
    const s = await onlineLease();
    const ids: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      const invoice = await addInvoice(s.leaseId, 950 + n, { totalPaise: 500_000 });
      ids.unshift((await captureProblemRefund(invoice, 500_000)).refundId);
    }
    await moveTo(ids[1]!, 'PENDING');

    const seen: unknown[] = [];
    let cursor: string | null = null;
    do {
      const next: string = cursor === null ? '' : `&cursor=${cursor}`;
      const page = await list(s.owner, `?unfinished=true&limit=1${next}`);
      seen.push(...page.items.map((item) => item['id']));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(ids);

    const statements = (limit: number) =>
      countStatements(() => api(s.owner).get(`/razorpay-refunds?limit=${limit}`));
    expect(await statements(3)).toBe(await statements(1));
  });

  it('refuses an unknown filter or value', async () => {
    const s = await onlineLease();
    expect((await api(s.owner).get('/razorpay-refunds?unfinished=2')).status).toBe(400);
    expect((await api(s.owner).get('/razorpay-refunds?state=PENDING')).status).toBe(400);
  });
});

describe('GET /razorpay-refunds: who may read it', () => {
  it('a tenant is refused, even one whose refund is on it; so is nobody', async () => {
    const { s } = await depositRefund();
    const asTenant = await api(await tokenOf(s.priya)).get('/razorpay-refunds');
    expect(asTenant.status).toBe(403);
    expect(asTenant.body.items).toBeUndefined();
    expect((await api('not-a-token').get('/razorpay-refunds')).status).toBe(401);
  });
});
