import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { drawnBy, glyphsIn, pageCount } from '../../test/pdfHelpers.js';
import {
  me,
  portalWorld,
  privateValues,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import * as draw from './invoices.pdf.draw.js';

// Piece 72: GET /invoices/:id/pdf and GET /me/invoices/:id/pdf. NOW is 12:00 on 17 Dec 2026 in India.

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Invoice not found' } };

let world: PortalWorld;
let rentId: string; // ₹15,000 for December on the home Priya and Arjun share

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
  await prisma.appSettings.create({
    data: { id: 1, businessName: 'Sunrise Rentals', businessAddress: '12 MG Road' },
  });
  world = await portalWorld();
  rentId = await addInvoice(world.home, 901, {
    type: 'RENT',
    totalPaise: 1_500_000,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const asOwner = (id: string) => api(world.owner).get(`/invoices/${id}/pdf`);
const asTenant = async (tenantId: string, id: string) =>
  me(await tokenOf(tenantId), `/invoices/${id}/pdf`);

// Both copies, which must say the same.
async function textsOf(id: string): Promise<string[]> {
  const owner = await drawnBy(() => asOwner(id));
  const tenant = await drawnBy(() => asTenant(world.priya, id));
  expect([owner.result.status, tenant.result.status]).toEqual([200, 200]);
  expect(tenant.texts).toEqual(owner.texts);
  return tenant.texts;
}

const amountAfter = (texts: string[], label: string) => texts[texts.indexOf(label) + 1];

async function creditNote(id: string, amountPaise: number, reason: string): Promise<string> {
  const res = await api(world.owner).post(`/invoices/${id}/credit-notes`, { amountPaise, reason });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.creditNote.number;
}

describe('the invoice as a PDF', () => {
  it('is a file under its number, and is never cached', async () => {
    for (const res of [await asOwner(rentId), await asTenant(world.arjun, rentId)]) {
      expect(res.status).toBe(200);
      expect(res.get('Content-Type')).toBe('application/pdf');
      expect(res.get('Content-Disposition')).toBe('attachment; filename="INV-2026-000901.pdf"');
      expect(res.get('Cache-Control')).toBe('no-store');
      expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
      expect(pageCount(res.body)).toBe(1);
    }
  });

  it('says who owes what for which flat, the same for the Owner and the tenant', async () => {
    await recordCash(world.owner, rentId, world.arjun, 400_000);
    const texts = await textsOf(rentId);
    expect(texts).toEqual(
      expect.arrayContaining([
        'Sunrise Rentals',
        '12 MG Road',
        'INV-2026-000901',
        '1 December 2026',
        '5 December 2026',
        'Priya Sharma and Arjun Mehta', // both owe it, the primary tenant first
        '101, Sunrise Apartments\n12 MG Road, Bengaluru, Karnataka 560001',
        'Rent for December 2026',
        'Charge 901',
        'Paid by bank transfer by Arjun Mehta on 2 December 2026 (RCPT-2026-000001)',
        '-₹4,000',
      ]),
    );
    expect(amountAfter(texts, 'Total')).toBe('₹15,000');
    expect(amountAfter(texts, 'Balance due')).toBe('₹11,000');
    expect(texts.at(-1)).toMatch(/^As of 17 December 2026\./);
    expect(texts.join()).not.toMatch(/VOID|CREDITED|CLOSED|Credit notes/);
  });

  it('has nobody’s contact details, no payment reference, and no payment that didn’t count', async () => {
    const wrong = await recordCash(world.owner, rentId, world.priya, 111_100);
    const reason = 'Arjun paid this';
    await api(world.owner).post(`/payments/${wrong}/reverse`, { reason });
    await addPendingPayment(rentId, 222_200, world.priya);
    const hidden = await privateValues([world.priya, world.arjun]);
    const texts = (await textsOf(rentId)).join('\n');
    for (const value of [...hidden, 'UTR-1', reason, '₹1,111', '₹2,222']) {
      expect(texts).not.toContain(value);
    }
    expect(texts).toContain('Balance due\n₹15,000');
  });
});

describe('an invoice that changed after it was issued says so', () => {
  it('void: stamped, nothing owed, and not why', async () => {
    const reason = 'Priya’s brother complained';
    const res = await api(world.owner).post(`/invoices/${rentId}/void`, { reason });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const texts = await textsOf(rentId);
    expect(texts).toContain('VOID. Cancelled on 17 December 2026: nothing is owed.');
    expect(texts.at(-1)).toBe('VOID'); // the stamp, drawn over everything
    expect(amountAfter(texts, 'Balance due')).toBe('₹0');
    expect(amountAfter(texts, 'Total')).toBe('₹15,000'); // what was issued stays readable
    expect(texts.join()).not.toContain('brother');
  });

  it('partly credited: how much, by which note, and why', async () => {
    const number = await creditNote(rentId, 500_000, 'No water for a week');
    const texts = await textsOf(rentId);
    expect(texts).toContain(`₹5,000 CREDITED, by ${number}.`);
    expect(texts).toContain(`${number}, 17 December 2026, ₹5,000: No water for a week`);
    expect(texts).toContain("Paid from the lease's credit on 17 December 2026");
    expect(amountAfter(texts, 'Balance due')).toBe('₹10,000'); // taken off once, not twice
    expect(texts).not.toContain('CREDITED');
  });

  it('credited in full, by two notes: stamped', async () => {
    const one = await creditNote(rentId, 500_000, 'No water');
    const two = await creditNote(rentId, 1_000_000, 'Nor light');
    const texts = await textsOf(rentId);
    expect(texts).toContain(`CREDITED in full, by ${one} and ${two}.`);
    expect(texts.at(-1)).toBe('CREDITED');
    expect(amountAfter(texts, 'Balance due')).toBe('₹0');
  });

  // The credit was taken off it again, so it is owed although it was credited.
  it('credited in full but owed again: the balance says so', async () => {
    await creditNote(rentId, 1_500_000, 'No water');
    const credit = await prisma.payment.findFirstOrThrow({ where: { method: 'CREDIT' } });
    const undo = { reason: 'Keep it for January' };
    expect((await api(world.owner).post(`/payments/${credit.id}/reverse`, undo)).status).toBe(200);
    const texts = await textsOf(rentId);
    expect(texts.at(-1)).toBe('CREDITED');
    expect(amountAfter(texts, 'Balance due')).toBe('₹15,000');
    expect(texts.join()).not.toContain('nothing is owed');
  });

  it('a deposit no longer collected', async () => {
    const id = await addInvoice(world.home, 902, {
      type: 'DEPOSIT',
      status: 'CLOSED',
      totalPaise: 3_000_000,
      paidPaise: 1_000_000,
    });
    const texts = await textsOf(id);
    expect(texts).toContain(
      "CLOSED on 17 December 2026. What wasn't paid by then is no longer owed.",
    );
    expect(texts).toContain('Security deposit');
    expect(texts.at(-1)).toBe('CLOSED');
    expect(amountAfter(texts, 'Balance due')).toBe('₹0');
  });
});

describe('who may download it', () => {
  it('everyone on the invoice’s lease, also after it ended', async () => {
    const old = await addInvoice(world.old, 903);
    expect((await asTenant(world.asha, old)).status).toBe(200);
    expect((await asTenant(world.arjun, old)).status).toBe(200);
    // Priya joined at the renewal, so the lease before it isn't hers.
    const refused = await asTenant(world.priya, old);
    expect([refused.status, refused.body]).toEqual([404, NOT_FOUND]);
  });

  it('nobody else: another household, the wrong role, no token, an unknown id', async () => {
    const theirs = await addInvoice(world.other, 904);
    for (const res of [
      await asTenant(world.meera, rentId),
      await asTenant(world.priya, theirs),
      await asTenant(world.priya, randomUUID()),
      await asTenant(world.priya, 'abc'),
      await asOwner(randomUUID()),
      await asOwner('abc'),
    ]) {
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
      expect(res.get('Content-Disposition')).toBeUndefined();
    }
    expect((await api(await tokenOf(world.priya)).get(`/invoices/${rentId}/pdf`)).status).toBe(403);
    expect((await me(world.owner, `/invoices/${rentId}/pdf`)).status).toBe(403);
    for (const path of [`/invoices/${rentId}/pdf`, `/me/invoices/${rentId}/pdf`]) {
      expect((await request(app).get(`/api/v1${path}`)).status).toBe(401);
    }
  });
});

describe('the page', () => {
  it('20 long lines and many payments: every amount is there, on numbered pages', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({
      kind: 'OTHER',
      description: `${i + 1}. ${'पानी की टंकी की मरम्मत repair '.repeat(6)}`.slice(0, 200).trim(),
      amountPaise: 100_000 + i,
    }));
    const res = await api(world.owner).post('/invoices', { leaseId: world.home, lines });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { id } = res.body.invoice;
    for (let i = 0; i < 12; i += 1) {
      await recordCash(world.owner, id, world.priya, 10_001);
    }
    const { result, texts } = await drawnBy(() => asOwner(id));
    const pages = pageCount(result.body);
    expect(pages).toBe(3); // a row that doesn't fit takes its amount along to the next page
    expect(texts).toContain(`Page ${pages} of ${pages}`);
    for (let i = 0; i < 20; i += 1) {
      expect(texts).toContain(`₹1,000${i === 0 ? '' : `.${String(i).padStart(2, '0')}`}`);
    }
    expect(texts.filter((text) => text === '-₹100.01')).toHaveLength(12);
    expect(glyphsIn(result.body)).not.toContain(0); // no empty boxes
  });

  it('part of a month names the days', async () => {
    const id = await addInvoice(world.home, 905, {
      type: 'RENT',
      periodStart: '2026-11-21',
      periodEnd: '2026-11-30',
    });
    await prisma.invoice.update({ where: { id }, data: { daysBilled: 10, daysInMonth: 30 } });
    expect(await textsOf(id)).toContain(
      'Rent for November 2026\n21 November 2026 to 30 November 2026, 10 of 30 days',
    );
  });

  it('a JSON 500 and no download, if drawing fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(draw, 'renderInvoice').mockRejectedValueOnce(new Error('no ink'));
    const res = await asOwner(rentId);
    expect(res.status).toBe(500);
    expect(res.get('Content-Type')).toContain('application/json');
    expect(res.get('Content-Disposition')).toBeUndefined();
  });
});
