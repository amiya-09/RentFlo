import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  type InvoiceFixture,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 24: POST /invoices/:id/void, against the real app and test Postgres. The races are
// in invoices.corrections.races.test.ts. NOW is 12:00 on 10 Dec in India.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function setup(status: LeaseStatus = 'ACTIVE') {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(flatId!, status, [{ tenantId: priya, role: 'PRIMARY' }]);
  return { owner, priya, leaseId };
}

function voidIt(token: string, invoiceId: string, reason = 'Raised by mistake') {
  return api(token).post(`/invoices/${invoiceId}/void`, { reason });
}

function creditNote(token: string, invoiceId: string, amountPaise: number) {
  return api(token).post(`/invoices/${invoiceId}/credit-notes`, { amountPaise, reason: 'Less' });
}

describe('POST /invoices/:id/void', () => {
  it('voids an untouched charge: nothing is owed, the row and its number stay, audited', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);

    const res = await voidIt(owner, invoiceId, '  Raised by mistake ');
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.invoice).toMatchObject({
      id: invoiceId,
      number: 'INV-2026-000901',
      status: 'VOID',
      totalPaise: 1_000_000,
      balancePaise: 0,
      voidedAt: '2026-12-10T06:30:00.000Z',
      voidReason: 'Raised by mistake',
      creditablePaise: 0,
      allowedActions: [],
    });

    const user = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    expect(await prisma.auditLog.findFirst({ where: { action: 'INVOICE_VOIDED' } })).toMatchObject({
      actorType: 'OWNER',
      actorUserId: user.id,
      entityType: 'INVOICE',
      entityId: invoiceId,
      reason: 'Raised by mistake',
      before: { status: 'ISSUED' },
      after: { status: 'VOID' },
      ip: expect.any(String),
    });

    const again = await voidIt(owner, invoiceId);
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'INV-2026-000901 is already VOID.',
    });
  });

  it('voiding rent waives the month (D10), and the response says so', async () => {
    const { owner, leaseId } = await setup();
    const generated = await api(owner).post('/invoices/generate', { leaseId, month: '2026-12' });

    const res = await voidIt(owner, generated.body.invoice.id);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([
      {
        code: 'RENT_MONTH_WAIVED',
        message:
          "Voiding INV-2026-000001 waives the rent for December 2026: it can't be billed again. A wrong amount needs a credit note, not a void. If rent is still owed for the month, raise a charge.",
      },
    ]);

    const again = await api(owner).post('/invoices/generate', { leaseId, month: '2026-12' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      created: false,
      invoice: { id: generated.body.invoice.id, status: 'VOID' },
      warnings: [{ code: 'RENT_MONTH_WAIVED' }],
    });
  });

  it('refuses an invoice with money paid or a payment pending', async () => {
    const { owner, leaseId } = await setup();
    const paid = await addInvoice(leaseId, 901, { status: 'PAID' });
    const pending = await addInvoice(leaseId, 902);
    await addPendingPayment(pending, 250_050);

    const a = await voidIt(owner, paid);
    expect(a.status).toBe(409);
    expect(a.body.error).toEqual({
      code: 'VOID_BLOCKED',
      message:
        "INV-2026-000901 can't be voided: ₹10,000 has been paid on it. To lower it, issue a credit note instead.",
    });
    const b = await voidIt(owner, pending);
    expect(b.status).toBe(409);
    expect(b.body.error).toEqual({
      code: 'VOID_BLOCKED',
      message:
        "INV-2026-000902 can't be voided: a payment of ₹2,500.50 is pending on it. To lower it, issue a credit note instead.",
    });
    expect(await prisma.invoice.count({ where: { status: 'VOID' } })).toBe(0);
  });

  it('refuses an invoice with a credit note even when nothing is paid or pending on it', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const older = await addInvoice(leaseId, 902, { dueDate: '2026-11-05' });
    // The whole invoice is reserved, so the credit note's credit goes to the other one.
    const paymentId = await addPendingPayment(invoiceId, 1_000_000);
    const note = await creditNote(owner, invoiceId, 400_000);
    expect(note.body.credit.applied).toMatchObject([{ invoiceId: older, amountPaise: 400_000 }]);
    // Then that payment fails: nothing paid, nothing pending. Voiding now would lower it twice.
    await prisma.payment.update({ where: { id: paymentId }, data: { status: 'FAILED' } });

    const res = await voidIt(owner, invoiceId);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'VOID_BLOCKED',
      message:
        "INV-2026-000901 can't be voided: it has been credited by CN-2026-000001. To lower it, issue a credit note instead.",
    });
    const detail = await api(owner).get(`/invoices/${invoiceId}`);
    expect(detail.body.invoice).toMatchObject({
      paidPaise: 0,
      allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE'],
    });
  });

  it('names every reason, and doesn`t suggest a credit note when all of it is credited', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    await creditNote(owner, invoiceId, 600_000);
    await creditNote(owner, invoiceId, 400_000);
    const res = await voidIt(owner, invoiceId);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      "INV-2026-000901 can't be voided: ₹10,000 has been paid on it; it has been credited by CN-2026-000001, CN-2026-000002. It has already been credited in full.",
    );
    await expectLedgerConsistent(leaseId);
  });

  it('refuses DEPOSIT invoices, unknown ids and bad bodies, and is for the Owner only', async () => {
    const { owner, leaseId } = await setup();
    const deposit = await voidIt(owner, await addInvoice(leaseId, 901, { type: 'DEPOSIT' }));
    expect(deposit.status).toBe(409);
    expect(deposit.body.error).toEqual({
      code: 'DEPOSIT_INVOICE',
      message: "INV-2026-000901 is a deposit invoice, which can't be voided.",
    });
    expect((await voidIt(owner, randomUUID())).status).toBe(404);
    expect((await voidIt(owner, 'nope')).status).toBe(404);

    const invoiceId = await addInvoice(leaseId, 902);
    for (const body of [{}, { reason: '  ' }, { reason: 'x'.repeat(501) }, { reason: 'x', a: 1 }]) {
      expect((await api(owner).post(`/invoices/${invoiceId}/void`, body)).status).toBe(400);
    }
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await voidIt(tenantToken, invoiceId)).status).toBe(403);
    const anonymous = await request(app)
      .post(`/api/v1/invoices/${invoiceId}/void`)
      .send({ reason: 'x' });
    expect(anonymous.status).toBe(401);
    expect(await prisma.invoice.count({ where: { status: 'VOID' } })).toBe(0);
  });

  it('clears the way to archive a tenant: a void invoice owes nothing', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901);
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(409);
    expect((await voidIt(owner, invoiceId)).status).toBe(200);
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);
  });
});

describe('allowedActions and creditablePaise on the invoice page', () => {
  it.each<[string, InvoiceFixture, number, string[]]>([
    ['ISSUED', {}, 1_000_000, ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE', 'VOID']],
    [
      'PARTIALLY_PAID',
      { status: 'PARTIALLY_PAID' },
      1_000_000,
      ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE'],
    ],
    ['PAID', { status: 'PAID' }, 1_000_000, ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE']],
    ['VOID', { status: 'VOID' }, 0, []],
    ['DEPOSIT', { type: 'DEPOSIT' }, 0, ['RECORD_PAYMENT']],
  ])('%s', async (_name, fixture, creditablePaise, allowedActions) => {
    const { owner, leaseId } = await setup();
    const res = await api(owner).get(`/invoices/${await addInvoice(leaseId, 901, fixture)}`);
    expect(res.body.invoice).toMatchObject({ creditedPaise: 0, creditablePaise, allowedActions });
  });

  it('a pending payment takes VOID away', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    await addPendingPayment(invoiceId, 100);
    const res = await api(owner).get(`/invoices/${invoiceId}`);
    expect(res.body.invoice.allowedActions).toEqual(['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE']);
  });
});
