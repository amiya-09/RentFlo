import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { addCredit, addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { capture, fail } from '../../test/onlinePaymentHelpers.js';
import { drawnBy } from '../../test/pdfHelpers.js';
import {
  me,
  portalWorld,
  privateValues,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import * as draw from './payments.receipt.draw.js';

// Piece 36: GET /payments/:id/receipt and GET /me/payments/:id/receipt.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const RAZORPAY_ID = 'pay_29QQoUBi66xm2f';
const error = (what: string) => ({ error: { code: 'NOT_FOUND', message: `${what} not found` } });

let world: PortalWorld;
let invoiceId: string; // ₹10,000 on the home Priya and Arjun share

beforeEach(async () => {
  await prisma.appSettings.create({
    data: { id: 1, businessName: 'Sunrise Rentals', businessAddress: '12 MG Road' },
  });
  world = await portalWorld();
  invoiceId = await addInvoice(world.home, 901);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function asOwner(paymentId: string) {
  return api(world.owner).get(`/payments/${paymentId}/receipt`);
}

async function asTenant(tenantId: string, paymentId: string) {
  return me(await tokenOf(tenantId), `/payments/${paymentId}/receipt`);
}

// Both copies, which must say the same.
async function receiptOf(paymentId: string): Promise<string[]> {
  const owner = await drawnBy(() => asOwner(paymentId));
  const tenant = await drawnBy(() => asTenant(world.priya, paymentId));
  expect([owner.result.status, tenant.result.status]).toEqual([200, 200]);
  expect(tenant.texts).toEqual(owner.texts);
  return tenant.texts;
}

describe('the receipt', () => {
  it('is a PDF to download under its number, and is never cached', async () => {
    const id = await recordCash(world.owner, invoiceId, world.priya, 1_400_000);
    for (const res of [await asOwner(id), await asTenant(world.priya, id)]) {
      expect(res.status).toBe(200);
      expect(res.get('Content-Type')).toBe('application/pdf');
      expect(res.get('Content-Disposition')).toBe('attachment; filename="RCPT-2026-000001.pdf"');
      expect(res.get('Cache-Control')).toBe('no-store');
      expect(Buffer.isBuffer(res.body)).toBe(true);
      expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
      expect(Number(res.get('Content-Length'))).toBe(res.body.length);
    }
  });

  it('says who paid what for which flat, the same for the Owner and the tenant', async () => {
    const id = await recordCash(world.owner, invoiceId, world.arjun, 1_400_000);
    const texts = await receiptOf(id);
    expect(texts).toEqual(
      expect.arrayContaining([
        'Sunrise Rentals',
        '12 MG Road',
        'RCPT-2026-000001',
        '2 December 2026',
        'Arjun Mehta',
        '101, Sunrise Apartments\n12 MG Road, Bengaluru, Karnataka 560001',
        'Bank transfer',
        'UTR-1',
        '₹14,000',
        'Applied to INV-2026-000901',
        '₹10,000',
        "Added to the lease's credit",
        '₹4,000',
      ]),
    );
  });

  it('online, then refunded: stamped, and no id of Razorpay`s or way to reach anybody', async () => {
    const id = await addPendingPayment(invoiceId, 400_000, world.arjun);
    await capture(id);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id } });
    const hidden = [
      stored.razorpayOrderId!,
      stored.razorpayPaymentId!,
      ...(await privateValues([world.priya, world.arjun])),
    ];
    const before = (await receiptOf(id)).join('\n');
    expect(before).toContain('Online payment');
    expect(before).not.toContain('REFUNDED');

    await prisma.payment.update({ where: { id }, data: { status: 'REFUNDED' } });
    const after = await receiptOf(id);
    expect(after).toContain('REFUNDED. This money was paid back.');
    expect(after.at(-1)).toBe('REFUNDED');
    for (const value of hidden) {
      expect(before + after.join('\n')).not.toContain(value);
    }
  });

  it('reversed: stamped on the next download, without the Owner`s reason', async () => {
    const id = await recordCash(world.owner, invoiceId, world.priya, 500_000);
    expect((await receiptOf(id)).join()).not.toContain('REVERSED');
    const reason = 'Arjun paid this, not Priya';
    expect((await api(world.owner).post(`/payments/${id}/reverse`, { reason })).status).toBe(200);
    const texts = await receiptOf(id);
    expect(texts.at(-1)).toBe('REVERSED');
    expect(texts.join('\n')).toMatch(/REVERSED on \d+ \w+ \d{4}\. This receipt is no longer valid/);
    expect(texts.join('\n')).not.toContain('Arjun');
    expect(texts).toContain('RCPT-2026-000001'); // the number stays
  });
});

describe('who may download it', () => {
  it('everyone on the payment`s lease, whoever paid, also after it ended', async () => {
    const id = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    expect((await asTenant(world.arjun, id)).status).toBe(200);

    const oldInvoice = await addInvoice(world.old, 902);
    const old = await recordCash(world.owner, oldInvoice, world.asha, 100_000);
    expect((await asTenant(world.asha, old)).status).toBe(200);
    expect((await asTenant(world.arjun, old)).status).toBe(200);
    // Priya joined at the renewal, so the lease before it isn't hers.
    const refused = await asTenant(world.priya, old);
    expect([refused.status, refused.body]).toEqual([404, error('Payment')]);
  });

  it('nobody else: another tenant, the wrong role, no token, an unknown id', async () => {
    const id = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    const priya = await tokenOf(world.priya);
    for (const res of [
      await asTenant(world.meera, id),
      await asTenant(world.priya, randomUUID()),
      await asTenant(world.priya, 'abc'),
      await asOwner(randomUUID()),
      await asOwner('abc'),
    ]) {
      expect([res.status, res.body]).toEqual([404, error('Payment')]);
    }
    expect((await api(priya).get(`/payments/${id}/receipt`)).status).toBe(403);
    expect((await me(world.owner, `/payments/${id}/receipt`)).status).toBe(403);
    for (const path of [`/payments/${id}/receipt`, `/me/payments/${id}/receipt`]) {
      expect((await request(app).get(`/api/v1${path}`)).status).toBe(401);
    }
  });
});

describe('a payment without one', () => {
  async function expectNone(paymentId: string) {
    for (const res of [await asOwner(paymentId), await asTenant(world.priya, paymentId)]) {
      expect([res.status, res.body]).toEqual([404, error('Receipt')]);
      expect(res.get('Content-Disposition')).toBeUndefined();
    }
  }

  it('online: still waiting, failed, or not what we asked for', async () => {
    const id = await addPendingPayment(invoiceId, 400_000, world.priya);
    await expectNone(id);
    await fail(id);
    await expectNone(id);
    const wrong = await addPendingPayment(invoiceId, 400_000, world.priya);
    await capture(wrong, { amountPaise: 399_900 });
    await expectNone(wrong);
  });

  it('paid from the lease`s credit', async () => {
    await addCredit(world.home, 300_000);
    const charge = await api(world.owner).post('/invoices', {
      leaseId: world.home,
      lines: [{ kind: 'OTHER', description: 'Broken window', amountPaise: 300_000 }],
    });
    expect(charge.status, JSON.stringify(charge.body)).toBe(201);
    const { id } = await prisma.payment.findFirstOrThrow({ where: { method: 'CREDIT' } });
    await expectNone(id);
  });

  it('paid from the deposit', async () => {
    // As a deduction writes it (payments.settle.ts); no ledger is looked at here.
    const { id } = await prisma.payment.create({
      data: {
        invoiceId,
        method: 'DEPOSIT_ADJUSTMENT',
        status: 'SUCCEEDED',
        amountPaise: 100_000,
        appliedPaise: 100_000,
        paidOn: new Date('2026-12-02'),
      },
    });
    await expectNone(id);
  });
});

describe('when it can`t be made', () => {
  it('a JSON 500 and no download, if drawing fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    vi.spyOn(draw, 'renderReceipt').mockRejectedValueOnce(new Error('no ink'));
    const res = await asOwner(id);
    expect([res.status, res.body]).toEqual([500, { error: { message: 'no ink' } }]);
    expect(res.get('Content-Type')).toContain('application/json');
    expect(res.get('Content-Disposition')).toBeUndefined();
  });

  it('a 500 without a settings row: it couldn`t say who received the money', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    await prisma.appSettings.deleteMany();
    expect((await asOwner(id)).status).toBe(500);
  });
});

// HANDOFF §9: a capture that didn't match is recorded by hand, with Razorpay's id as the
// reference. Since piece 33 the portal sent that reference to everyone on the lease.
it('a Razorpay id typed as the reference stays with the Owner, also in the portal', async () => {
  const id = await recordCash(world.owner, invoiceId, world.priya, 100_000);
  const kept = await recordCash(world.owner, invoiceId, world.priya, 100_000);
  await prisma.payment.update({ where: { id }, data: { reference: `Razorpay ${RAZORPAY_ID}` } });
  await prisma.payment.update({ where: { id: kept }, data: { reference: 'rent pay_december' } });

  expect((await receiptOf(id)).join('\n')).not.toContain(RAZORPAY_ID);
  expect(await receiptOf(kept)).toContain('rent pay_december');

  const priya = await tokenOf(world.priya);
  for (const path of [
    '/payments',
    `/payments/${id}`,
    `/payments/${kept}`,
    `/invoices/${invoiceId}`,
  ]) {
    const res = await me(priya, path);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(RAZORPAY_ID);
    if (!path.endsWith(id)) {
      expect(res.text).toContain('rent pay_december');
    }
  }
  expect((await api(world.owner).get('/payments')).text).toContain(RAZORPAY_ID);
});
