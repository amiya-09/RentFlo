import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { fromDateOnly } from '../../lib/dates.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  invoiceNumber,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';

// Piece 25b: POST /invoices/:id/payments, against the real app and test Postgres. The races
// are in payments.races.test.ts. Invoices are ₹10,000 (1,000,000 paise) unless a test says
// otherwise, numbered from 901 so they never clash with numbers the app hands out.

const NOON_10_DEC = '2026-12-10T06:30:00.000Z'; // 12:00 in India

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOON_10_DEC));
});

afterEach(() => {
  vi.useRealTimers();
});

async function setup(status: LeaseStatus = 'ACTIVE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flats[0]!,
    status,
    [{ tenantId: priya, role: 'PRIMARY' }],
    fixture,
  );
  return { owner, flats, priya, leaseId };
}

function bodyFor(payerTenantId: string, extra: object = {}) {
  return {
    method: 'CASH',
    amountPaise: 1_000_000,
    paidOn: '2026-12-09',
    payerTenantId,
    requestId: randomUUID(),
    ...extra,
  };
}

function pay(token: string, invoiceId: string, body: object) {
  return api(token).post(`/invoices/${invoiceId}/payments`, body);
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

// The audit row's `after`, exact: toMatchObject would let extra keys through.
async function auditAfter() {
  const row = await prisma.auditLog.findFirstOrThrow({
    where: { action: 'PAYMENT_RECORDED_OFFLINE' },
    orderBy: { id: 'desc' },
  });
  return row.after;
}

describe('POST /invoices/:id/payments', () => {
  it('records a full payment: receipt, PAID invoice, no credit, audited', async () => {
    const { owner, flats, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);

    const res = await pay(
      owner,
      invoiceId,
      bodyFor(priya, { method: 'UPI_DIRECT', reference: '  UTR 4417  ' }),
    );
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['created', 'credit', 'invoice', 'payment']);
    expect(res.body.created).toBe(true);
    expect(res.body.credit).toEqual({
      createdPaise: 0,
      applied: [],
      balancePaise: 0,
      sweptPaise: 0,
    });
    const view = {
      id: expect.any(String),
      method: 'UPI_DIRECT',
      status: 'SUCCEEDED',
      amountPaise: 1_000_000,
      appliedPaise: 1_000_000,
      creditedPaise: 0,
      paidOn: '2026-12-09',
      receiptNumber: 'RCPT-2026-000001',
      reference: 'UTR 4417',
      payer: { id: priya, name: 'Priya Sharma' },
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
    };
    expect(res.body.payment).toEqual({
      ...view,
      invoice: { id: invoiceId, number: invoiceNumber(901), type: 'CHARGE', status: 'PAID' },
      lease: { id: leaseId, status: 'ACTIVE' },
      flat: { id: flats[0], number: '101' },
      floor: { id: expect.any(String), number: 1, label: null },
      building: { id: expect.any(String), name: 'Sunrise Apartments' },
    });
    expect(res.body.invoice).toMatchObject({
      status: 'PAID',
      paidPaise: 1_000_000,
      balancePaise: 0,
      availablePaise: 0,
      payments: [view],
      allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE'], // no VOID once it's paid
    });

    // Its own series: no invoice or credit note number was used.
    expect(await counterRows()).toEqual([{ key: 'RECEIPT:2026', value: 1 }]);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: res.body.payment.id } });
    expect(stored.paidAt).toBeNull(); // the Owner knows the day, not the moment
    await expectLedgerConsistent(leaseId);

    const user = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'PAYMENT_RECORDED_OFFLINE' },
    });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: user.id,
      entityType: 'PAYMENT',
      entityId: stored.id,
      before: null,
      ip: expect.any(String),
    });
    expect(audit.after).toEqual({
      receiptNumber: 'RCPT-2026-000001',
      leaseId,
      invoiceId,
      invoiceNumber: invoiceNumber(901),
      method: 'UPI_DIRECT',
      amountPaise: 1_000_000,
      appliedPaise: 1_000_000,
      paidOn: '2026-12-09',
      payerTenantId: priya,
      deposit: null,
      creditCreatedPaise: 0,
      creditApplied: [],
      creditSweep: null,
    });
  });

  it('takes part payments, each with its own receipt, until the invoice is paid', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const first = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 400_000 }));
    expect(first.body.invoice).toMatchObject({
      status: 'PARTIALLY_PAID',
      balancePaise: 600_000,
      availablePaise: 600_000,
    });
    const second = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 600_000 }));
    expect(second.body.payment.receiptNumber).toBe('RCPT-2026-000002');
    expect(second.body.invoice.status).toBe('PAID');
    await expectLedgerConsistent(leaseId);
  });

  it('pays other unpaid invoices with the excess, and keeps what is left as credit', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const other = await addInvoice(leaseId, 902, { totalPaise: 300_000, dueDate: '2026-12-20' });

    const res = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 1_500_000 }));
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({
      amountPaise: 1_500_000, // the receipt is for all the money received
      appliedPaise: 1_000_000,
      creditedPaise: 500_000,
    });
    const applied = [
      {
        invoiceId: other,
        number: invoiceNumber(902),
        paymentId: expect.any(String),
        amountPaise: 300_000,
      },
    ];
    expect(res.body.credit).toEqual({
      createdPaise: 500_000,
      applied,
      balancePaise: 200_000,
      sweptPaise: 0,
    });
    expect(await stateOf(other)).toEqual(['PAID', 300_000]);

    const rows = await prisma.creditTransaction.findMany({
      where: { leaseId },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => [r.type, r.amountPaise, r.paymentId, r.occurredOn])).toEqual([
      // The day the money arrived, and the day the credit was used.
      ['OVERPAYMENT', 500_000, res.body.payment.id, fromDateOnly('2026-12-09')],
      [
        'APPLIED',
        -300_000,
        res.body.credit.applied[0].paymentId as string,
        fromDateOnly('2026-12-10'),
      ],
    ]);
    expect(await auditAfter()).toMatchObject({
      amountPaise: 1_500_000,
      appliedPaise: 1_000_000,
      creditCreatedPaise: 500_000,
      creditApplied: applied,
      creditSweep: null,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('turns all of a payment on a PAID invoice into credit: rent paid in advance', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { status: 'PAID' });
    const res = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 700_000 }));
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({ appliedPaise: 0, creditedPaise: 700_000 });
    expect(res.body.credit).toEqual({
      createdPaise: 700_000,
      applied: [],
      balancePaise: 700_000,
      sweptPaise: 0,
    });
    expect(res.body.invoice).toMatchObject({ status: 'PAID', paidPaise: 1_000_000 });
    await expectLedgerConsistent(leaseId);
  });

  it('leaves room for a pending Razorpay payment; the rest becomes credit', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    await addPendingPayment(invoiceId, 700_000);
    const res = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 500_000 }));
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({ appliedPaise: 300_000, creditedPaise: 200_000 });
    expect(res.body.invoice).toMatchObject({
      paidPaise: 300_000,
      pendingPaise: 700_000,
      availablePaise: 0,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('refuses a VOID invoice and uses no receipt number', async () => {
    const { owner, priya, leaseId } = await setup();
    const voided = await addInvoice(leaseId, 901, { status: 'VOID' });
    const res = await pay(owner, voided, bodyFor(priya));
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: "INV-2026-000901 is VOID, so it can't take a payment.",
    });
    expect(await counterRows()).toEqual([]);
    const next = await pay(owner, await addInvoice(leaseId, 902), bodyFor(priya));
    expect(next.body.payment.receiptNumber).toBe('RCPT-2026-000001');
  });

  it('refuses a future day and a payer who isn`t on the lease, both at once', async () => {
    const { owner, leaseId } = await setup();
    const stranger = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const invoiceId = await addInvoice(leaseId, 901);
    const res = await pay(owner, invoiceId, bodyFor(stranger, { paidOn: '2026-12-11' }));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      message: 'Validation failed',
      details: [
        { path: ['paidOn'], message: "The payment date can't be after today (2026-12-10)." },
        { path: ['payerTenantId'], message: 'The payer must be a tenant on this lease.' },
      ],
    });
    // Each alone is refused too, and an id that is nobody's reads the same as a stranger's.
    const nobody = await pay(owner, invoiceId, bodyFor(randomUUID()));
    expect(nobody.body.error.details).toHaveLength(1);
    expect(nobody.body.error.details[0].path).toEqual(['payerTenantId']);
    expect(await prisma.payment.count()).toBe(0);
    expect(await counterRows()).toEqual([]);
  });

  it('takes "today" from the Owner`s time zone, not UTC', async () => {
    vi.setSystemTime(new Date('2026-12-10T20:00:00.000Z')); // 01:30 on the 11th in India
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const tomorrow = await pay(owner, invoiceId, bodyFor(priya, { paidOn: '2026-12-12' }));
    expect(tomorrow.status).toBe(400);
    const today = await pay(owner, invoiceId, bodyFor(priya, { paidOn: '2026-12-11' }));
    expect(today.status).toBe(201);
  });

  it('numbers the receipt in the year it`s recorded, not the year it was paid', async () => {
    vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z')); // 01:30 on 1 Jan 2027 in India
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const res = await pay(owner, invoiceId, bodyFor(priya, { paidOn: '2026-12-30' }));
    expect(res.body.payment).toMatchObject({
      receiptNumber: 'RCPT-2027-000001',
      paidOn: '2026-12-30',
    });
    expect(await counterRows()).toEqual([{ key: 'RECEIPT:2027', value: 1 }]);
  });

  it('refuses a lease with an archived member: the money would be owed to them', async () => {
    const { owner, flats, priya } = await setup();
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const leaseId = await addLeaseWithRoster(flats[1]!, 'ENDED', [
      { tenantId: priya, role: 'PRIMARY' },
      { tenantId: rahul, role: 'CO_TENANT' },
    ]);
    const invoiceId = await addInvoice(leaseId, 901);
    // Archive refuses while the lease owes money, so this state needs a direct write.
    await prisma.tenant.update({ where: { id: rahul }, data: { archivedAt: new Date() } });
    // Even old rent finally handed over: the Owner unarchives first (piece 27c), so a payment
    // can never leave credit owed to an archived tenant.
    const res = await pay(owner, invoiceId, bodyFor(priya));
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Rahul Verma is archived. Unarchive them before recording this payment.',
    });
    expect(await prisma.payment.count()).toBe(0);
    await prisma.tenant.update({ where: { id: rahul }, data: { archivedAt: null } });
    expect((await pay(owner, invoiceId, bodyFor(rahul))).status).toBe(201);
  });

  it('refuses bad bodies, unknown invoices, tenants and anonymous calls', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const bad: [object, string][] = [
      [{ method: 'RAZORPAY' }, 'method'], // only the webhook may say Razorpay paid
      [{ method: 'CREDIT' }, 'method'],
      [{ amountPaise: 0 }, 'amountPaise'],
      [{ amountPaise: -5 }, 'amountPaise'],
      [{ amountPaise: 10.5 }, 'amountPaise'],
      [{ amountPaise: 2_147_483_648 }, 'amountPaise'],
      [{ paidOn: '2026-02-30' }, 'paidOn'],
      [{ reference: '   ' }, 'reference'],
      [{ reference: 'x'.repeat(101) }, 'reference'],
      [{ payerTenantId: 'nope' }, 'payerTenantId'],
      [{ requestId: undefined }, 'requestId'],
    ];
    for (const [extra, field] of bad) {
      const res = await pay(owner, invoiceId, bodyFor(priya, extra));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.body.error.details[0].path, JSON.stringify(extra)).toEqual([field]);
    }
    const extraKey = await pay(owner, invoiceId, bodyFor(priya, { status: 'SUCCEEDED' }));
    expect(extraKey.status).toBe(400);

    expect((await pay(owner, randomUUID(), bodyFor(priya))).status).toBe(404);
    expect((await pay(owner, 'nope', bodyFor(priya))).status).toBe(404);
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await pay(tenantToken, invoiceId, bodyFor(priya))).status).toBe(403);
    const anonymous = await request(app)
      .post(`/api/v1/invoices/${invoiceId}/payments`)
      .send(bodyFor(priya));
    expect(anonymous.status).toBe(401);
    expect(await prisma.payment.count()).toBe(0);
  });
});

describe('requestId', () => {
  it('a retry returns the first payment with 200 and writes nothing', async () => {
    const { owner, priya, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const body = bodyFor(priya, { amountPaise: 1_200_000 });
    const first = await pay(owner, invoiceId, body);
    expect(first.status).toBe(201);

    // Uppercase is the same uuid; the reference isn't compared.
    const again = await pay(owner, invoiceId, {
      ...body,
      requestId: body.requestId.toUpperCase(),
      reference: 'typed the second time',
    });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, created: false, credit: null });
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.creditTransaction.count()).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_RECORDED_OFFLINE' } })).toBe(1);
    expect(await counterRows()).toEqual([{ key: 'RECEIPT:2026', value: 1 }]);
    await expectLedgerConsistent(leaseId);
  });

  it('refuses the same id for a different payment, naming the field', async () => {
    const { owner, priya, leaseId } = await setup();
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    await prisma.leaseTenant.create({ data: { leaseId, tenantId: rahul, role: 'CO_TENANT' } });
    const invoiceId = await addInvoice(leaseId, 901);
    const otherInvoice = await addInvoice(leaseId, 902);
    const body = bodyFor(priya, { amountPaise: 100_000 });
    expect((await pay(owner, invoiceId, body)).status).toBe(201);

    const different: [string, string, object][] = [
      ['invoice', otherInvoice, {}],
      ['amount', invoiceId, { amountPaise: 100_001 }],
      ['method', invoiceId, { method: 'UPI_DIRECT' }],
      ['day', invoiceId, { paidOn: '2026-12-08' }],
      ['payer', invoiceId, { payerTenantId: rahul }],
    ];
    for (const [name, target, extra] of different) {
      const res = await pay(owner, target, { ...body, ...extra });
      expect(res.status, name).toBe(400);
      expect(res.body.error.details, name).toEqual([
        {
          path: ['requestId'],
          message:
            'This request was already used to record a different payment. Reload the form and try again.',
        },
      ]);
    }
    expect(await prisma.payment.count()).toBe(1);
  });
});

describe('deposit invoices', () => {
  const DEPOSIT = 6_000_000; // ₹60,000

  it('a part payment is collected but the deposit stays PENDING; the last one makes it HELD', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });

    const part = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 2_000_000 }));
    expect(part.status).toBe(201);
    const deposit = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    expect(part.body.invoice).toMatchObject({
      status: 'PARTIALLY_PAID',
      deposit: {
        id: deposit.id,
        status: 'PENDING',
        balancePaise: 2_000_000,
        requiredPaise: DEPOSIT,
      },
    });
    expect(await auditAfter()).toMatchObject({
      deposit: {
        depositId: deposit.id,
        collectedPaise: 2_000_000,
        balancePaise: 2_000_000,
        status: 'PENDING',
      },
    });
    const rows = await prisma.depositTransaction.findMany({ where: { depositId: deposit.id } });
    expect(rows).toMatchObject([
      {
        type: 'COLLECTION',
        amountPaise: 2_000_000,
        paymentId: part.body.payment.id,
        occurredOn: fromDateOnly('2026-12-09'), // the day the money arrived
      },
    ]);

    const rest = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 4_000_000 }));
    expect(rest.body.invoice).toMatchObject({
      status: 'PAID',
      deposit: { status: 'HELD', balancePaise: DEPOSIT },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('one transfer for deposit and first rent pays both; only the deposit part is collected', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    const rent = await addInvoice(leaseId, 902, { totalPaise: 1_500_000 });
    const res = await pay(owner, invoiceId, bodyFor(priya, { amountPaise: 7_500_000 }));
    expect(res.body.credit).toMatchObject({ createdPaise: 1_500_000, balancePaise: 0 });
    expect(res.body.invoice.deposit).toMatchObject({ status: 'HELD', balancePaise: DEPOSIT });
    expect(await stateOf(rent)).toEqual(['PAID', 1_500_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('works the other way round too: the excess from the rent collects the deposit', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const depositInvoice = await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      totalPaise: DEPOSIT,
    });
    const rent = await addInvoice(leaseId, 902, { totalPaise: 1_500_000 });
    const res = await pay(owner, rent, bodyFor(priya, { amountPaise: 7_500_000 }));
    expect(res.body.credit.applied).toMatchObject([
      { invoiceId: depositInvoice, amountPaise: DEPOSIT },
    ]);
    expect(await prisma.deposit.findUnique({ where: { leaseId } })).toMatchObject({
      status: 'HELD',
      balancePaise: DEPOSIT,
    });
    await expectLedgerConsistent(leaseId);
  });

  it('refuses once the deposit is being settled, and writes nothing', async () => {
    const { owner, priya, leaseId } = await setup('ACTIVE', { depositPaise: DEPOSIT });
    const invoiceId = await addInvoice(leaseId, 901, { type: 'DEPOSIT', totalPaise: DEPOSIT });
    // Piece 26 will set this at move-out; no endpoint can yet.
    await prisma.deposit.update({ where: { leaseId }, data: { status: 'IN_SETTLEMENT' } });
    const res = await pay(owner, invoiceId, bodyFor(priya));
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: "This lease's deposit is IN_SETTLEMENT, so no more of it can be collected.",
    });
    expect(await prisma.payment.count()).toBe(0);
    expect(await counterRows()).toEqual([]);
  });
});
