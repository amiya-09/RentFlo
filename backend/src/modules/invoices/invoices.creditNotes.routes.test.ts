import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { addInvoice, expectLedgerConsistent, invoiceNumber } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 24: POST /invoices/:id/credit-notes, against the real app and test Postgres. The
// races are in invoices.corrections.races.test.ts. NOW is 12:00 on 10 Dec in India.
// Invoices are ₹10,000 (1,000,000 paise) unless a test says otherwise; their numbers start
// at 901, so they never clash with the Counter's.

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

function credit(token: string, invoiceId: string, amountPaise: unknown, reason = 'Wrong amount') {
  return api(token).post(`/invoices/${invoiceId}/credit-notes`, { amountPaise, reason });
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

function amountError(message: string) {
  return { message: 'Validation failed', details: [{ path: ['amountPaise'], message }] };
}

describe('POST /invoices/:id/credit-notes', () => {
  it('lowers an unpaid invoice: numbered, paid onto it as credit, audited', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);

    const res = await credit(owner, invoiceId, 300_000, '  Broken lift in December  ');
    expect(res.status).toBe(201);
    const { creditNote, invoice } = res.body;
    expect(creditNote).toEqual({
      id: expect.any(String),
      number: 'CN-2026-000001',
      invoiceId,
      amountPaise: 300_000,
      reason: 'Broken lift in December',
      occurredOn: '2026-12-10',
    });
    const applied = [
      {
        invoiceId,
        number: invoiceNumber(901),
        paymentId: expect.any(String),
        amountPaise: 300_000,
      },
    ];
    expect(res.body.credit).toEqual({ applied, balancePaise: 0, sweptPaise: 0 });
    expect(invoice).toMatchObject({
      status: 'PARTIALLY_PAID',
      totalPaise: 1_000_000, // the invoice itself never changes
      paidPaise: 300_000,
      balancePaise: 700_000,
      creditNotes: [
        {
          id: creditNote.id,
          number: 'CN-2026-000001',
          amountPaise: 300_000,
          reason: 'Broken lift in December',
          occurredOn: '2026-12-10',
          createdAt: expect.any(String),
        },
      ],
      creditedPaise: 300_000,
      creditablePaise: 700_000,
      payments: [
        {
          id: res.body.credit.applied[0].paymentId,
          method: 'CREDIT',
          status: 'SUCCEEDED',
          amountPaise: 300_000,
          appliedPaise: 300_000,
          creditedPaise: 0,
          paidOn: '2026-12-10',
          receiptNumber: null,
          reference: null,
          payer: null,
          reversedAt: null,
          reversalReason: null,
          allowedActions: ['REVERSE'],
          createdAt: expect.any(String),
        },
      ],
      allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE'],
    });

    // Its own series: no invoice number was used.
    expect(await counterRows()).toEqual([{ key: 'CREDIT_NOTE:2026', value: 1 }]);
    await expectLedgerConsistent(leaseId);

    const user = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'CREDIT_NOTE_ISSUED' },
    });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: user.id,
      entityType: 'INVOICE',
      entityId: invoiceId,
      reason: 'Broken lift in December',
      ip: expect.any(String),
    });
    expect(audit.after).toEqual({
      creditNoteId: creditNote.id,
      number: 'CN-2026-000001',
      leaseId,
      amountPaise: 300_000,
      creditApplied: applied,
      creditSweep: null,
    });
  });

  it('on a PAID invoice the credit waits, then pays the next charge', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { status: 'PAID' });

    const res = await credit(owner, invoiceId, 400_000);
    expect(res.status).toBe(201);
    expect(res.body.credit).toEqual({ applied: [], balancePaise: 400_000, sweptPaise: 0 });
    expect(res.body.invoice).toMatchObject({ status: 'PAID', creditedPaise: 400_000 });
    await expectLedgerConsistent(leaseId);

    const charge = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 }],
    });
    expect(charge.status).toBe(201);
    expect(charge.body.invoice).toMatchObject({
      number: 'INV-2026-000001',
      status: 'PAID',
      balancePaise: 0,
      payments: [{ method: 'CREDIT', appliedPaise: 150_000 }],
    });
    await expectLedgerConsistent(leaseId);
    const lease = await api(owner).get(`/leases/${leaseId}`);
    expect(lease.body.lease.creditBalancePaise).toBe(250_000);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'INVOICE_ISSUED' } });
    expect(audit.after).toMatchObject({
      creditApplied: [
        {
          invoiceId: charge.body.invoice.id,
          number: 'INV-2026-000001',
          paymentId: charge.body.invoice.payments[0].id,
          amountPaise: 150_000,
        },
      ],
    });
  });

  it('pays its own invoice first, then the lease`s oldest unpaid', async () => {
    const { owner, leaseId } = await setup();
    const older = await addInvoice(leaseId, 901, { dueDate: '2026-11-05' });
    const own = await addInvoice(leaseId, 902, { status: 'PARTIALLY_PAID', paidPaise: 800_000 });

    const res = await credit(owner, own, 500_000); // only 200,000 is still owed on it
    expect(res.body.credit).toMatchObject({
      applied: [
        { invoiceId: own, amountPaise: 200_000 },
        { invoiceId: older, amountPaise: 300_000 },
      ],
      balancePaise: 0,
    });
    expect(res.body.invoice.status).toBe('PAID');
    await expectLedgerConsistent(leaseId);
  });

  it('allows up to the total minus earlier credit notes, to the paisa', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901, { totalPaise: 1_500_000 });
    // Another invoice's credit notes don't count.
    const other = await addInvoice(leaseId, 902);
    expect((await credit(owner, other, 1_000_000)).status).toBe(201);

    const tooMuch = await credit(owner, invoiceId, 1_500_001);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toEqual(
      amountError(
        'At most ₹15,000 can be credited on INV-2026-000901 (total ₹15,000, already credited ₹0).',
      ),
    );

    expect((await credit(owner, invoiceId, 800_000)).status).toBe(201);
    const over = await credit(owner, invoiceId, 700_001);
    expect(over.status).toBe(400);
    expect(over.body.error).toEqual(
      amountError(
        'At most ₹7,000 can be credited on INV-2026-000901 (total ₹15,000, already credited ₹8,000).',
      ),
    );

    const rest = await credit(owner, invoiceId, 700_000);
    expect(rest.status).toBe(201);
    expect(rest.body.creditNote.number).toBe('CN-2026-000003'); // the refusals used none
    expect(rest.body.invoice).toMatchObject({
      status: 'PAID',
      creditablePaise: 0,
      allowedActions: ['RECORD_PAYMENT'],
    });

    const full = await credit(owner, invoiceId, 1);
    expect(full.status).toBe(400);
    expect(full.body.error).toEqual(
      amountError('INV-2026-000901 has already been credited in full (₹15,000).'),
    );
    await expectLedgerConsistent(leaseId);
  });

  it('is numbered in the year of the Owner`s day', async () => {
    const { leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    vi.setSystemTime(new Date('2026-12-31T19:00:00.000Z')); // 1 Jan 00:30 in India
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const token = await signAccessToken({ userId: user.id, role: 'OWNER' });
    const res = await credit(token, invoiceId, 100);
    expect(res.body.creditNote).toMatchObject({
      number: 'CN-2027-000001',
      occurredOn: '2027-01-01',
    });
  });

  it('refuses VOID and DEPOSIT invoices and unknown ids, using no number', async () => {
    const { owner, leaseId } = await setup();
    const voided = await credit(owner, await addInvoice(leaseId, 901, { status: 'VOID' }), 100);
    expect(voided.status).toBe(409);
    expect(voided.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'INV-2026-000901 is VOID, so it owes nothing to credit.',
    });
    const deposit = await credit(owner, await addInvoice(leaseId, 902, { type: 'DEPOSIT' }), 100);
    expect(deposit.status).toBe(409);
    expect(deposit.body.error).toEqual({
      code: 'DEPOSIT_INVOICE',
      message: 'INV-2026-000902 is a deposit invoice. Credit notes are for rent and charges.',
    });
    expect((await credit(owner, randomUUID(), 100)).status).toBe(404);
    expect((await credit(owner, 'nope', 100)).status).toBe(404);
    expect(await counterRows()).toEqual([]);
    expect(await prisma.creditTransaction.count()).toBe(0);
  });

  it('checks the body strictly, and is for the Owner only', async () => {
    const { owner, leaseId } = await setup();
    const invoiceId = await addInvoice(leaseId, 901);
    const path = `/invoices/${invoiceId}/credit-notes`;
    for (const body of [
      { reason: 'x' },
      { amountPaise: 0, reason: 'x' },
      { amountPaise: -5, reason: 'x' },
      { amountPaise: 10.5, reason: 'x' },
      { amountPaise: '100', reason: 'x' },
      { amountPaise: 100 },
      { amountPaise: 100, reason: '   ' },
      { amountPaise: 100, reason: 'x'.repeat(501) },
      { amountPaise: 100, reason: 'x', occurredOn: '2026-12-01' },
    ]) {
      expect((await api(owner).post(path, body)).status, JSON.stringify(body)).toBe(400);
    }
    const tenant = await createUser({ email: 'portal@example.com', role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenant.id, role: 'TENANT' });
    expect((await credit(tenantToken, invoiceId, 100)).status).toBe(403);
    const anonymous = await request(app)
      .post(`/api/v1${path}`)
      .send({ amountPaise: 100, reason: 'x' });
    expect(anonymous.status).toBe(401);
    expect(await prisma.creditTransaction.count()).toBe(0);
  });

  it('refuses an ENDED lease with an archived member: the credit would be owed to them', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const invoiceId = await addInvoice(leaseId, 901, { status: 'PAID' });
    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);

    const res = await credit(owner, invoiceId, 100_000);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Priya Sharma is archived. Unarchive them before issuing this credit note.',
    });
    expect(await prisma.creditTransaction.count()).toBe(0);
    await expectLedgerConsistent(leaseId);
  });
});
