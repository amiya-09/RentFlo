import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { addInvoice, addPendingPayment, invoiceNumber } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, newTenant } from '../../test/leaseHelpers.js';
import { api, newBuilding, newFlat, newFloor, ownerToken } from '../../test/propertyHelpers.js';

// Piece 25b: GET /payments and the payment fields of the invoice and lease pages. NOW is
// 12:00 on 10 Dec in India.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function pay(token: string, invoiceId: string, payerTenantId: string, extra: object) {
  const res = await api(token).post(`/invoices/${invoiceId}/payments`, {
    method: 'CASH',
    amountPaise: 100_000,
    paidOn: '2026-12-10',
    payerTenantId,
    requestId: randomUUID(),
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body.payment.id as string;
}

// Two buildings, a lease in each, and five payments in this order:
//   cash     Priya, Sunrise, 1 Dec
//   upi      Priya, Sunrise, 5 Dec: ₹3,000 too much, so it also makes…
//   credit   …a CREDIT payment on Sunrise's other invoice, 10 Dec
//   bank     Rahul, Lakeview, 10 Dec
//   pending  a Razorpay order on Lakeview's invoice, with no day yet
async function setup() {
  const owner = await ownerToken();
  const sunrise = await newBuilding(owner);
  const lakeview = await newBuilding(owner, { name: 'Lakeview' });
  const flatIn = async (buildingId: string) =>
    newFlat(owner, await newFloor(owner, buildingId, { number: 1 }), { number: '101' });
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  const sunriseLease = await addLeaseWithRoster(await flatIn(sunrise), 'ACTIVE', [
    { tenantId: priya, role: 'PRIMARY' },
  ]);
  const lakeviewLease = await addLeaseWithRoster(await flatIn(lakeview), 'ACTIVE', [
    { tenantId: rahul, role: 'PRIMARY' },
  ]);
  const first = await addInvoice(sunriseLease, 901);
  const second = await addInvoice(sunriseLease, 902);
  const third = await addInvoice(lakeviewLease, 903);

  const cash = await pay(owner, first, priya, { paidOn: '2026-12-01' });
  const upi = await pay(owner, first, priya, {
    method: 'UPI_DIRECT',
    paidOn: '2026-12-05',
    amountPaise: 1_200_000,
  });
  const { id: credit } = await prisma.payment.findFirstOrThrow({ where: { method: 'CREDIT' } });
  const bank = await pay(owner, third, rahul, { method: 'BANK_TRANSFER' });
  const pending = await addPendingPayment(third, 50_000);
  return {
    owner,
    sunrise,
    priya,
    sunriseLease,
    second,
    ids: { cash, upi, credit, bank, pending },
  };
}

async function listIds(token: string, query: string) {
  const res = await api(token).get(`/payments${query}`);
  expect(res.status, query).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id) as string[];
}

describe('GET /payments', () => {
  it('lists every payment newest first, in pages', async () => {
    const { owner, ids } = await setup();
    const all = [ids.pending, ids.bank, ids.credit, ids.upi, ids.cash];
    expect(await listIds(owner, '')).toEqual(all);

    const one = await api(owner).get('/payments?limit=2');
    expect(one.body.items.map((i: { id: string }) => i.id)).toEqual(all.slice(0, 2));
    const two = await api(owner).get(`/payments?limit=2&cursor=${one.body.nextCursor}`);
    expect(two.body.items.map((i: { id: string }) => i.id)).toEqual(all.slice(2, 4));
    const three = await api(owner).get(`/payments?limit=2&cursor=${two.body.nextCursor}`);
    expect(three.body.items.map((i: { id: string }) => i.id)).toEqual(all.slice(4));
    expect(three.body.nextCursor).toBeNull();
  });

  it('a row says which invoice, lease and flat it`s for; a CREDIT or pending one has gaps', async () => {
    const { owner, sunriseLease, sunrise, second } = await setup();
    const res = await api(owner).get('/payments');
    const [pending, , credit] = res.body.items;
    expect(credit).toEqual({
      id: expect.any(String),
      method: 'CREDIT',
      status: 'SUCCEEDED',
      amountPaise: 300_000,
      appliedPaise: 300_000,
      creditedPaise: 0,
      paidOn: '2026-12-10',
      receiptNumber: null, // no money arrived
      reference: null,
      payer: null,
      reversedAt: null,
      reversalReason: null,
      failureReason: null,
      captureProblem: null,
      captureResolvedAt: null,
      captureResolutionNote: null,
      lateCapture: false,
      refundablePaise: null, // offline: refunded by hand (piece 38c)
      captureRefund: null,
      allowedActions: ['REVERSE'],
      createdAt: expect.any(String),
      invoice: { id: second, number: invoiceNumber(902), type: 'CHARGE', status: 'PARTIALLY_PAID' },
      lease: { id: sunriseLease, status: 'ACTIVE' },
      flat: { id: expect.any(String), number: '101' },
      floor: { id: expect.any(String), number: 1, label: null },
      building: { id: sunrise, name: 'Sunrise Apartments' },
    });
    // Nothing applied yet, but none of it is credit either.
    expect(pending).toMatchObject({
      status: 'PENDING',
      paidOn: null,
      creditedPaise: 0,
      allowedActions: ['CHECK'],
    });
  });

  it('filters', async () => {
    const { owner, sunrise, priya, sunriseLease, ids } = await setup();
    const { cash, upi, credit, bank, pending } = ids;
    const cases: [string, string[]][] = [
      // Both ends included. A payment that hasn't arrived has no day, so dates leave it out.
      ['?from=2026-12-05', [bank, credit, upi]],
      ['?to=2026-12-05', [upi, cash]],
      ['?from=2026-12-05&to=2026-12-05', [upi]],
      ['?method=CASH', [cash]],
      ['?status=PENDING', [pending]],
      [`?payerTenantId=${priya}`, [upi, cash]], // the CREDIT one has no payer
      [`?leaseId=${sunriseLease}`, [credit, upi, cash]],
      [`?buildingId=${sunrise}`, [credit, upi, cash]],
      ['?internal=false', [pending, bank, upi, cash]],
      ['?internal=true', [credit]],
      [`?leaseId=${sunriseLease}&internal=false&from=2026-12-02`, [upi]],
      [`?leaseId=${randomUUID()}`, []],
    ];
    for (const [query, expected] of cases) {
      expect(await listIds(owner, query), query).toEqual(expected);
    }
  });

  it('shows why an online payment failed, and lists the ones Razorpay captured differently', async () => {
    const { owner, ids } = await setup();
    const problem = 'Razorpay reports ₹400 captured as pay_1, but this payment is for ₹500.';
    await prisma.payment.update({
      where: { id: ids.pending },
      data: { status: 'FAILED', failureReason: 'Card declined', captureProblem: problem },
    });
    const res = await api(owner).get('/payments?captureProblem=true');
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      id: ids.pending,
      status: 'FAILED',
      creditedPaise: 0,
      failureReason: 'Card declined',
      captureProblem: problem,
    });
    const { cash, upi, credit, bank } = ids;
    expect(await listIds(owner, '?captureProblem=false')).toEqual([bank, credit, upi, cash]);
    // The invoice page's rows have it too.
    const page = await api(owner).get(`/invoices/${res.body.items[0].invoice.id}`);
    expect(page.body.invoice.payments.at(-1)).toMatchObject({ captureProblem: problem });
  });

  it('refuses bad filters, and everyone but the Owner', async () => {
    const owner = await ownerToken();
    for (const [query, field] of [
      ['?from=2026-12-10&to=2026-12-09', 'to'],
      ['?from=10-12-2026', 'from'],
      ['?method=GOLD', 'method'],
      ['?status=DONE', 'status'],
      ['?leaseId=nope', 'leaseId'],
      ['?internal=maybe', 'internal'],
      ['?captureProblem=maybe', 'captureProblem'],
    ]) {
      const res = await api(owner).get(`/payments${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.details[0].path, query).toEqual([field]);
    }
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await api(tenantToken).get('/payments')).status).toBe(403);
    expect((await request(app).get('/api/v1/payments')).status).toBe(401);
  });
});

describe('the invoice and lease pages', () => {
  it('the invoice page has what the payment form needs: room left and who can pay', async () => {
    const { owner, priya, sunriseLease } = await setup();
    const rahul = await newTenant(owner, 'Anil Kumar', 'anil@example.com');
    await prisma.leaseTenant.create({
      data: { leaseId: sunriseLease, tenantId: rahul, role: 'CO_TENANT' },
    });
    const invoiceId = await addInvoice(sunriseLease, 910, { status: 'PARTIALLY_PAID' });
    await addPendingPayment(invoiceId, 200_000);
    const open = (await api(owner).get(`/invoices/${invoiceId}`)).body.invoice;
    expect(open).toMatchObject({
      balancePaise: 500_000,
      pendingPaise: 200_000,
      availablePaise: 300_000,
      deposit: null,
    });
    expect(open.members).toEqual([
      { id: priya, name: 'Priya Sharma', role: 'PRIMARY' }, // first, though Anil sorts before
      { id: rahul, name: 'Anil Kumar', role: 'CO_TENANT' },
    ]);

    const voided = await addInvoice(sunriseLease, 911, { status: 'VOID' });
    const closed = (await api(owner).get(`/invoices/${voided}`)).body.invoice;
    expect(closed).toMatchObject({ availablePaise: 0, allowedActions: [] });
  });

  it('the lease page shows its latest 12 payments, newest first, and only its own', async () => {
    const { owner, priya, sunriseLease, second, ids } = await setup();
    const lease = async () => (await api(owner).get(`/leases/${sunriseLease}`)).body.lease;
    expect((await lease()).payments.map((p: { id: string }) => p.id)).toEqual([
      ids.credit,
      ids.upi,
      ids.cash,
    ]);

    const later: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      later.unshift(await pay(owner, second, priya, { amountPaise: 1_000 }));
    }
    const page = await lease();
    expect(page.payments.map((p: { id: string }) => p.id)).toEqual([...later, ids.credit]);
    expect(page.payments[0]).toMatchObject({
      invoice: { id: second },
      payer: { id: priya, name: 'Priya Sharma' },
    });
  });
});
