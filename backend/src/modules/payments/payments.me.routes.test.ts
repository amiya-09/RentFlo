import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { fromDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { capture, fail } from '../../test/onlinePaymentHelpers.js';
import {
  countStatements,
  coTenant,
  me,
  portalWorld,
  primary,
  privateValues,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 33: the tenant portal's payments (GET /me/payments, /me/payments/:id).

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOT_FOUND = { code: 'NOT_FOUND', message: 'Payment not found' };

let world: PortalWorld;
let priya: string; // access tokens
let arjun: string;
let invoiceId: string; // ₹10,000 on the home Priya and Arjun share

beforeEach(async () => {
  world = await portalWorld();
  priya = await tokenOf(world.priya);
  arjun = await tokenOf(world.arjun);
  invoiceId = await addInvoice(world.home, 901);
});

async function ids(token: string, query = ''): Promise<string[]> {
  const res = await me(token, `/payments${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id);
}

// One payment as the portal shows it in its three places, which must agree: in the list, on its
// own, and on its invoice's page (there without the invoice and the place).
async function seenBy(token: string, paymentId: string) {
  const list = await me(token, '/payments');
  const own = await me(token, `/payments/${paymentId}`);
  const page = await me(token, `/invoices/${invoiceId}`);
  expect([list.status, own.status, page.status]).toEqual([200, 200, 200]);
  const same = (item: { id: string }) => item.id === paymentId;
  expect(list.body.items.find(same)).toEqual(own.body.payment);
  const onInvoice = page.body.invoice.payments.find(same);
  expect(own.body.payment).toEqual({
    ...onInvoice,
    invoice: expect.anything(),
    lease: expect.anything(),
    flat: expect.anything(),
    floor: expect.anything(),
    building: expect.anything(),
  });
  return { payment: own.body.payment, text: list.text + own.text + page.text };
}

// ── What a tenant sees ──

describe('a payment in the portal', () => {
  it('the money, the payer and what it was for; tenant fields only', async () => {
    const paymentId = await recordCash(world.owner, invoiceId, world.arjun, 1_400_000);
    const hidden = await privateValues([world.priya, world.arjun]);

    const { payment, text } = await seenBy(priya, paymentId);
    // Exact: a field added by accident fails here.
    expect(payment).toEqual({
      id: paymentId,
      method: 'BANK_TRANSFER',
      status: 'SUCCEEDED',
      amountPaise: 1_400_000,
      appliedPaise: 1_000_000,
      creditedPaise: 400_000,
      paidOn: '2026-12-02',
      receiptNumber: expect.stringMatching(/^RCPT-/),
      reference: 'UTR-1',
      payer: { name: 'Arjun Mehta', isMe: false },
      failureReason: null,
      reversedAt: null,
      createdAt: expect.any(String),
      invoice: { id: invoiceId, number: 'INV-2026-000901', type: 'CHARGE', status: 'PAID' },
      lease: { id: world.home, status: 'ACTIVE' },
      flat: { number: '101' },
      floor: { number: 1, label: null },
      building: { name: 'Sunrise Apartments' },
    });
    for (const value of hidden) {
      expect(text).not.toContain(value);
    }
    // Arjun sees the same payment as his own.
    expect((await seenBy(arjun, paymentId)).payment).toEqual({
      ...payment,
      payer: { name: 'Arjun Mehta', isMe: true },
    });
  });

  it("a reversed one shows when, not the Owner's reason", async () => {
    const paymentId = await recordCash(world.owner, invoiceId, world.priya, 500_000);
    const reason = "This was Meera's money";
    const reversed = await api(world.owner).post(`/payments/${paymentId}/reverse`, { reason });
    expect(reversed.status).toBe(200);

    const { payment, text } = await seenBy(priya, paymentId);
    expect(payment).toMatchObject({ status: 'REVERSED', reversedAt: expect.any(String) });
    expect(text).not.toContain(reason);
  });

  it('credit and the deposit have no payer', async () => {
    const common = { invoiceId, status: 'SUCCEEDED', paidOn: fromDateOnly('2026-12-02') } as const;
    for (const method of ['CREDIT', 'DEPOSIT_ADJUSTMENT'] as const) {
      const row = await prisma.payment.create({
        data: { ...common, method, amountPaise: 100_000, appliedPaise: 100_000 },
      });
      const { payment } = await seenBy(priya, row.id);
      expect(payment).toMatchObject({ method, payer: null, receiptNumber: null });
    }
  });

  it('why an online payment failed is only for the person who paid', async () => {
    const reason = 'Insufficient funds';
    // Still open: the first try was declined, and the payer can try again.
    const open = await addPendingPayment(invoiceId, 200_000, world.priya);
    await prisma.payment.update({ where: { id: open }, data: { failureReason: reason } });
    const failed = await addPendingPayment(invoiceId, 300_000, world.priya);
    await fail(failed, reason);

    for (const [paymentId, status] of [
      [open, 'PENDING'],
      [failed, 'FAILED'],
    ] as const) {
      const mine = await seenBy(priya, paymentId);
      expect(mine.payment).toMatchObject({ status, failureReason: reason, creditedPaise: 0 });
      const roommates = await seenBy(arjun, paymentId);
      expect(roommates.payment).toMatchObject({ status, failureReason: null });
      expect(roommates.text).not.toContain(reason);
    }
  });

  it.each(['payer', 'roommate'])(
    "one whose capture didn't match NEEDS_CHECK, without a reason: the %s",
    async (who) => {
      const token = who === 'payer' ? priya : arjun;
      const flagged = await addPendingPayment(invoiceId, 500_000, world.priya);
      // An earlier try was declined; a later one took the wrong amount.
      await prisma.payment.update({
        where: { id: flagged },
        data: { failureReason: 'Card declined' },
      });
      expect((await capture(flagged, { amountPaise: 400_000 })).outcome).toBe('MISMATCH');
      const ordinary = await addPendingPayment(invoiceId, 100_000, world.priya);
      await fail(ordinary);
      const stored = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
      expect(stored).toMatchObject({ status: 'FAILED', failureReason: 'Card declined' });

      const { payment, text } = await seenBy(token, flagged);
      expect(payment).toMatchObject({
        status: 'NEEDS_CHECK',
        failureReason: null,
        appliedPaise: 0,
        creditedPaise: 0,
        payer: { name: 'Priya Sharma', isMe: who === 'payer' },
      });
      for (const secret of [stored.captureProblem!, 'captureProblem', 'Card declined']) {
        expect(text).not.toContain(secret);
      }
      // An ordinary failure stays one: no warning on it.
      expect((await seenBy(token, ordinary)).payment.status).toBe('FAILED');
    },
  );
});

describe('GET /me/payments', () => {
  it('newest first; mine and leaseId narrow it, alone and together', async () => {
    const oldInvoice = await addInvoice(world.old, 902);
    const a = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    const b = await recordCash(world.owner, invoiceId, world.arjun, 100_000);
    const c = await recordCash(world.owner, oldInvoice, world.arjun, 100_000);
    const d = await recordCash(world.owner, oldInvoice, world.asha, 100_000);

    expect(await ids(arjun)).toEqual([d, c, b, a]);
    expect(await ids(arjun, '?mine=false')).toEqual([d, c, b, a]);
    expect(await ids(arjun, '?mine=true')).toEqual([c, b]);
    expect(await ids(arjun, `?leaseId=${world.home}`)).toEqual([b, a]);
    expect(await ids(arjun, `?leaseId=${world.home}&mine=true`)).toEqual([b]);

    const first = await me(arjun, '/payments?limit=3');
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([d, c, b]);
    expect(await ids(arjun, `?limit=3&cursor=${first.body.nextCursor}`)).toEqual([a]);
  });

  it('names the filter that is wrong', async () => {
    for (const [query, field] of [
      ['mine=yes', 'mine'],
      ['leaseId=abc', 'leaseId'],
    ]) {
      const res = await me(priya, `/payments?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.details[0].path, query).toEqual([field]);
    }
  });

  it('runs the same number of statements for one payment and for five', async () => {
    await addPendingPayment(invoiceId, 100_000, world.priya);
    const one = await countStatements(() => me(priya, '/payments'));
    for (const n of [902, 903, 904, 905]) {
      await addPendingPayment(await addInvoice(world.home, n), 100_000, world.arjun);
    }
    expect(await ids(priya)).toHaveLength(5);
    expect(one).toBeGreaterThan(1); // the counter really sees them
    expect(await countStatements(() => me(priya, '/payments'))).toBe(one);
  });
});

// ── What a tenant can't see ──

describe('whose payments', () => {
  it("is the same 404 for another tenant's, an unknown and a malformed id", async () => {
    const on = async (leaseId: string, n: number, payer: string) =>
      addPendingPayment(await addInvoice(leaseId, n), 100_000, payer);
    const draft = await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.priya)]);
    const cancelled = await addLeaseWithRoster(world.f104, 'CANCELLED', [coTenant(world.priya)]);
    const before = await on(world.old, 902, world.arjun); // the lease before Priya joined
    const hidden = [
      before,
      await on(world.other, 903, world.meera),
      await on(draft, 904, world.priya),
      await on(cancelled, 905, world.priya),
    ];

    for (const id of [...hidden, randomUUID(), 'not-a-uuid']) {
      const res = await me(priya, `/payments/${id}`);
      expect(res.status, id).toBe(404);
      expect(res.body.error, id).toEqual(NOT_FOUND);
    }
    expect(await ids(priya)).toEqual([]);
    expect(await ids(priya, '?mine=true')).toEqual([]);
    expect((await me(arjun, `/payments/${before}`)).status).toBe(200); // Arjun was on that lease
  });

  it('a filter, a tenant id or a cursor never reaches further', async () => {
    const own = await addPendingPayment(invoiceId, 100_000, world.priya);
    const others = await addInvoice(world.other, 902);
    await addPendingPayment(others, 100_000, world.meera);
    const meeras = await addPendingPayment(others, 100_000, world.meera);

    expect(await ids(priya, `?leaseId=${world.other}`)).toEqual([]);
    expect(await ids(priya, `?tenantId=${world.meera}`)).toEqual([own]);
    expect(await ids(priya, `?payerTenantId=${world.meera}`)).toEqual([own]);
    expect(await ids(priya, `?cursor=${meeras}`)).toEqual([own]);
  });

  it('needs an active tenant: no token 401, an Owner 403, login disabled 401', async () => {
    const paymentId = await addPendingPayment(invoiceId, 100_000, world.priya);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    await prisma.user.update({ where: { id: userId }, data: { loginEnabled: false } });
    for (const path of ['/payments', `/payments/${paymentId}`]) {
      expect((await request(app).get(`/api/v1/me${path}`)).status, path).toBe(401);
      expect((await me(world.owner, path)).status, path).toBe(403);
      expect((await me(priya, path)).status, path).toBe(401);
    }
  });
});
