import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { addDays, toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import { addInvoice, addPendingPayment, type InvoiceFixture } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { fail } from '../../test/onlinePaymentHelpers.js';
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

// Piece 33: the tenant portal's invoices (GET /me/invoices, /me/invoices/:id).

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOT_FOUND = { code: 'NOT_FOUND', message: 'Invoice not found' };

let world: PortalWorld;
let priya: string; // access tokens
let arjun: string;

beforeEach(async () => {
  world = await portalWorld();
  priya = await tokenOf(world.priya);
  arjun = await tokenOf(world.arjun);
});

async function numbers(token: string, query = ''): Promise<string[]> {
  const res = await me(token, `/invoices${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items.map((item: { number: string }) => item.number.slice(-3));
}

// ── What a tenant sees ──

describe('GET /me/invoices', () => {
  it('lists the invoices of my leases, newest first, tenant fields only', async () => {
    await addInvoice(world.old, 901, { status: 'PAID' });
    const invoiceId = await addInvoice(world.home, 902, {
      type: 'RENT',
      totalPaise: 3_100_000,
      dueDate: '2099-12-05',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
    await recordCash(world.owner, invoiceId, world.priya, 1_000_000);
    await addPendingPayment(invoiceId, 600_000, world.arjun);
    await addInvoice(world.other, 903);

    const res = await me(priya, '/invoices');
    expect(res.status).toBe(200);
    // Exact: a field added by accident fails here.
    expect(res.body).toEqual({
      items: [
        {
          id: invoiceId,
          number: 'INV-2026-000902',
          type: 'RENT',
          status: 'PARTIALLY_PAID',
          overdue: false,
          issueDate: '2026-12-01',
          dueDate: '2099-12-05',
          periodStart: '2026-12-01',
          periodEnd: '2026-12-31',
          totalPaise: 3_100_000,
          paidPaise: 1_000_000,
          balancePaise: 2_100_000,
          pendingPaise: 600_000,
          availablePaise: 1_500_000,
          canPay: true,
          lease: { id: world.home, status: 'ACTIVE' },
          flat: { number: '101' },
          floor: { number: 1, label: null },
          building: { name: 'Sunrise Apartments' },
        },
      ],
      nextCursor: null,
    });
    // The co-tenant sees the same, except that the ₹6,000 in progress is Arjun's own, so it's not
    // in their way (§2.7). And the ended lease Priya was never on.
    const arjuns = await me(arjun, '/invoices');
    expect(arjuns.body.items[0]).toEqual({ ...res.body.items[0], availablePaise: 2_100_000 });
    expect(arjuns.body.items[1]).toMatchObject({
      number: 'INV-2026-000901',
      lease: { id: world.old, status: 'ENDED' },
    });
    expect(arjuns.body.items).toHaveLength(2);
  });

  it('filters by status, unpaid and lease, alone and together', async () => {
    await addInvoice(world.old, 901, { status: 'PARTIALLY_PAID' });
    await addInvoice(world.home, 902);
    await addInvoice(world.home, 903, { status: 'PAID' });
    await addInvoice(world.home, 904, { status: 'VOID' });

    expect(await numbers(arjun)).toEqual(['904', '903', '902', '901']);
    expect(await numbers(arjun, '?status=PAID')).toEqual(['903']);
    expect(await numbers(arjun, '?unpaid=true')).toEqual(['902', '901']);
    expect(await numbers(arjun, '?unpaid=false')).toEqual(['904', '903', '902', '901']);
    expect(await numbers(arjun, `?leaseId=${world.old}`)).toEqual(['901']);
    expect(await numbers(arjun, `?unpaid=true&leaseId=${world.home}`)).toEqual(['902']);
    // Both hold, so nothing is both paid and unpaid.
    expect(await numbers(arjun, '?unpaid=true&status=PAID')).toEqual([]);
  });

  it('names the filter that is wrong', async () => {
    for (const [query, field] of [
      ['status=LATE', 'status'],
      ['unpaid=yes', 'unpaid'],
      ['leaseId=abc', 'leaseId'],
      ['limit=0', 'limit'],
    ]) {
      const res = await me(priya, `/invoices?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.details[0].path, query).toEqual([field]);
    }
  });

  it('pages without a gap or a repeat', async () => {
    for (const n of [901, 902, 903]) {
      await addInvoice(world.home, n);
    }
    const first = await me(priya, '/invoices?limit=2');
    expect(first.body.items.map((i: { number: string }) => i.number.slice(-3))).toEqual([
      '903',
      '902',
    ]);
    expect(await numbers(priya, `?limit=2&cursor=${first.body.nextCursor}`)).toEqual(['901']);
  });
});

describe('GET /me/invoices/:id', () => {
  it('adds the lines, credit notes and payments with their payers', async () => {
    const invoiceId = await addInvoice(world.home, 901, {
      totalPaise: 1_000_000,
      dueDate: '2099-12-05',
    });
    const cash = await recordCash(world.owner, invoiceId, world.priya, 300_000);
    const credit = await api(world.owner).post(`/invoices/${invoiceId}/credit-notes`, {
      amountPaise: 200_000,
      reason: 'Lift out of order',
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    const pending = await addPendingPayment(invoiceId, 100_000, world.arjun);
    const hidden = await privateValues([world.priya, world.arjun]);

    const res = await me(priya, `/invoices/${invoiceId}`);
    expect(res.status).toBe(200);
    const { payments, ...invoice } = res.body.invoice;
    expect(invoice).toEqual({
      id: invoiceId,
      number: 'INV-2026-000901',
      type: 'CHARGE',
      status: 'PARTIALLY_PAID',
      overdue: false,
      issueDate: '2026-12-01',
      dueDate: '2099-12-05',
      periodStart: null,
      periodEnd: null,
      totalPaise: 1_000_000,
      paidPaise: 500_000,
      balancePaise: 500_000,
      pendingPaise: 100_000,
      availablePaise: 400_000,
      canPay: true,
      lease: { id: world.home, status: 'ACTIVE' },
      flat: { number: '101' },
      floor: { number: 1, label: null },
      building: { name: 'Sunrise Apartments' },
      lines: [{ kind: 'OTHER', description: 'Charge 901', amountPaise: 1_000_000 }],
      daysBilled: null,
      daysInMonth: null,
      creditNotes: [
        {
          number: expect.stringMatching(/^CN-/),
          amountPaise: 200_000,
          reason: 'Lift out of order',
          occurredOn: toDateOnly(await ownerToday(prisma)),
        },
      ],
    });
    expect(payments).toEqual([
      {
        id: cash,
        method: 'BANK_TRANSFER',
        status: 'SUCCEEDED',
        amountPaise: 300_000,
        appliedPaise: 300_000,
        creditedPaise: 0,
        paidOn: '2026-12-02',
        receiptNumber: expect.stringMatching(/^RCPT-/),
        reference: 'UTR-1',
        payer: { name: 'Priya Sharma', isMe: true },
        failureReason: null,
        reversedAt: null,
        createdAt: expect.any(String),
      },
      expect.objectContaining({ method: 'CREDIT', amountPaise: 200_000, payer: null }),
      expect.objectContaining({
        id: pending,
        status: 'PENDING',
        payer: { name: 'Arjun Mehta', isMe: false },
      }),
    ]);
    // Nobody's ids or contact details, not even my own.
    for (const value of hidden) {
      expect(res.text).not.toContain(value);
    }
  });

  it.each<[string, InvoiceFixture, number, object]>([
    ['unpaid', {}, 0, { balancePaise: 1_000_000, availablePaise: 1_000_000, canPay: true }],
    ['all reserved', {}, 1_000_000, { balancePaise: 1_000_000, availablePaise: 0, canPay: false }],
    ['exactly ₹1 left', {}, 999_900, { availablePaise: 100, canPay: true }],
    ['99 paise left', {}, 999_901, { availablePaise: 99, canPay: false }],
    ['paid', { status: 'PAID' }, 0, { balancePaise: 0, availablePaise: 0, canPay: false }],
    ['void', { status: 'VOID' }, 0, { balancePaise: 0, availablePaise: 0, canPay: false }],
    [
      'a deposit no longer collected',
      { type: 'DEPOSIT', status: 'CLOSED', paidPaise: 400_000 },
      0,
      { balancePaise: 0, availablePaise: 0, canPay: false },
    ],
  ])('what can be paid: %s', async (_name, fixture, pendingPaise, expected) => {
    const invoiceId = await addInvoice(world.home, 901, fixture);
    if (pendingPaise > 0) {
      await addPendingPayment(invoiceId, pendingPaise, world.arjun); // a roommate's
    }
    const detail = await me(priya, `/invoices/${invoiceId}`);
    expect(detail.body.invoice).toMatchObject({ ...expected, pendingPaise });
    expect(detail.text).not.toContain('Raised by mistake'); // voidReason is the Owner's note
    const list = await me(priya, '/invoices');
    expect(list.body.items[0]).toMatchObject({ ...expected, pendingPaise });
  });

  it('my own payment in progress doesn`t take my Pay button away, only my roommate`s', async () => {
    const invoiceId = await addInvoice(world.home, 901);
    await addPendingPayment(invoiceId, 1_000_000, world.priya);
    const views = async (token: string) => [
      (await me(token, `/invoices/${invoiceId}`)).body.invoice,
      (await me(token, '/invoices')).body.items[0],
    ];
    for (const view of await views(priya)) {
      expect(view).toMatchObject({
        pendingPaise: 1_000_000,
        availablePaise: 1_000_000,
        canPay: true,
      });
    }
    for (const view of await views(arjun)) {
      expect(view).toMatchObject({ pendingPaise: 1_000_000, availablePaise: 0, canPay: false });
    }
  });

  it('a failed payment reserves nothing', async () => {
    const invoiceId = await addInvoice(world.home, 901);
    await fail(await addPendingPayment(invoiceId, 400_000));
    const res = await me(priya, `/invoices/${invoiceId}`);
    expect(res.body.invoice).toMatchObject({ pendingPaise: 0, availablePaise: 1_000_000 });
  });

  it("is overdue from the day after the due date, on the Owner's calendar", async () => {
    const today = await ownerToday(prisma);
    await addInvoice(world.home, 901, { dueDate: toDateOnly(today) });
    await addInvoice(world.home, 902, { dueDate: toDateOnly(addDays(today, -1)) });
    const res = await me(priya, '/invoices');
    expect(res.body.items.map((item: { overdue: boolean }) => item.overdue)).toEqual([true, false]);
  });
});

// ── What a tenant can't see ──

describe('whose invoices', () => {
  it("is the same 404 for another tenant's, an unknown and a malformed id", async () => {
    const meeras = await addInvoice(world.other, 901);
    const before = await addInvoice(world.old, 902); // the lease before Priya joined
    const draft = await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.priya)]);
    const cancelled = await addLeaseWithRoster(world.f104, 'CANCELLED', [coTenant(world.priya)]);
    const hidden = [await addInvoice(draft, 903), await addInvoice(cancelled, 904)];

    for (const id of [meeras, before, ...hidden, randomUUID(), 'not-a-uuid']) {
      const res = await me(priya, `/invoices/${id}`);
      expect(res.status, id).toBe(404);
      expect(res.body.error, id).toEqual(NOT_FOUND);
    }
    expect(await numbers(priya)).toEqual([]);
    expect((await me(arjun, `/invoices/${before}`)).status).toBe(200); // Arjun was on that lease
  });

  it('a filter, a tenant id or a cursor never reaches further', async () => {
    await addInvoice(world.home, 901);
    await addInvoice(world.other, 902);
    const meeras = await addInvoice(world.other, 903);

    expect(await numbers(priya, `?leaseId=${world.other}`)).toEqual([]);
    expect(await numbers(priya, `?leaseId=${randomUUID()}`)).toEqual([]);
    expect(await numbers(priya, `?tenantId=${world.meera}`)).toEqual(['901']);
    expect(await numbers(priya, `?cursor=${meeras}`)).toEqual(['901']);
  });

  it('needs an active tenant: no token 401, an Owner 403, login disabled 401', async () => {
    const invoiceId = await addInvoice(world.home, 901);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    await prisma.user.update({ where: { id: userId }, data: { loginEnabled: false } });
    for (const path of ['/invoices', `/invoices/${invoiceId}`]) {
      expect((await request(app).get(`/api/v1/me${path}`)).status, path).toBe(401);
      expect((await me(world.owner, path)).status, path).toBe(403);
      expect((await me(priya, path)).status, path).toBe(401);
    }
  });
});

it('the list runs the same number of statements for one invoice and for five', async () => {
  const invoiceWithPayments = async (n: number) => {
    const invoiceId = await addInvoice(world.home, n);
    await addPendingPayment(invoiceId, 100_000, world.priya);
    await addPendingPayment(invoiceId, 200_000, world.arjun);
  };
  await invoiceWithPayments(901);
  const one = await countStatements(() => me(priya, '/invoices'));
  for (const n of [902, 903, 904, 905]) {
    await invoiceWithPayments(n);
  }
  expect(await numbers(priya)).toHaveLength(5);
  expect(one).toBeGreaterThan(1); // the counter really sees them
  expect(await countStatements(() => me(priya, '/invoices'))).toBe(one);
});
