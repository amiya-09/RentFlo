import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, addPendingPayment } from '../../test/invoiceHelpers.js';
import { capture, fail, moneyRows, payIdOf } from '../../test/onlinePaymentHelpers.js';
import {
  me,
  portalWorld,
  recordCash,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 34a: the Owner resolves a capture that didn't match its payment
// (POST /payments/:id/resolve-capture-problem). NOW is 01:30 on 20 Dec in India, still the 19th
// in UTC, so a day worked out in the wrong zone shows.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = '2026-12-19T20:00:00.000Z';
const NOTE = 'Recorded by hand as RCPT-2026-000001';

let world: PortalWorld;
let invoiceId: string; // ₹10,000 on the home Priya and Arjun share
let flagged: string; // Priya's ₹5,000 order, of which Razorpay captured ₹4,000

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  world = await portalWorld();
  invoiceId = await addInvoice(world.home, 901);
  flagged = await addPendingPayment(invoiceId, 500_000, world.priya);
  // An earlier try was declined; a later one took the wrong amount.
  await prisma.payment.update({ where: { id: flagged }, data: { failureReason: 'Card declined' } });
  expect((await capture(flagged, { amountPaise: 400_000 })).outcome).toBe('MISMATCH');
});

afterEach(() => {
  vi.useRealTimers();
});

function resolve(paymentId: string, body: object = { note: NOTE }, token = world.owner) {
  return api(token).post(`/payments/${paymentId}/resolve-capture-problem`, body);
}

async function listIds(query: string): Promise<string[]> {
  const res = await api(world.owner).get(`/payments?${query}`);
  expect(res.status, query).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id);
}

async function resolutions() {
  return prisma.auditLog.findMany({ where: { action: 'CAPTURE_PROBLEM_RESOLVED' } });
}

describe('POST /payments/:id/resolve-capture-problem', () => {
  it('stores when and what was done, moves no money, and keeps the problem; audited', async () => {
    const before = await moneyRows();
    const row = (await api(world.owner).get('/payments')).body.items[0];
    expect(row).toMatchObject({
      id: flagged,
      captureProblem: expect.stringContaining('₹4,000'),
      captureResolvedAt: null,
      captureResolutionNote: null,
      allowedActions: ['RESOLVE_CAPTURE_PROBLEM', 'REFUND_CAPTURE_PROBLEM'],
    });

    const res = await resolve(flagged, { note: `  ${NOTE} ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      payment: {
        ...row, // nothing else about it changes, the problem included
        captureResolvedAt: NOW,
        captureResolutionNote: NOTE,
        allowedActions: [],
      },
    });

    const after = await moneyRows();
    expect({ ...after, payments: [], audits: [] }).toEqual({ ...before, payments: [], audits: [] });
    expect(await resolutions()).toMatchObject([
      {
        actorType: 'OWNER',
        actorUserId: expect.any(String),
        ip: expect.any(String),
        entityType: 'PAYMENT',
        entityId: flagged,
        reason: NOTE,
        before: { captureResolvedAt: null },
        after: {
          captureResolvedAt: NOW,
          captureProblem: row.captureProblem,
          leaseId: world.home,
          invoiceId,
          invoiceNumber: 'INV-2026-000901',
        },
      },
    ]);
  });

  it('once only: the second gets a 409 with the day, and the first note stays', async () => {
    expect((await resolve(flagged)).status).toBe(200);
    const again = await resolve(flagged, { note: 'Something else' });
    expect(again.status).toBe(409);
    expect(again.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This was already resolved on 2026-12-20.', // the Owner's day, not UTC's
    });
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
    expect(stored.captureResolutionNote).toBe(NOTE);
    expect(await resolutions()).toHaveLength(1);
  });

  it('refuses a payment without a problem, and an unknown or malformed id', async () => {
    const ordinary = await addPendingPayment(invoiceId, 100_000, world.priya);
    await fail(ordinary);
    const cash = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    for (const id of [ordinary, cash]) {
      const res = await resolve(id);
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'INVALID_STATUS',
        message: 'This payment has no capture problem.',
      });
    }
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const res = await resolve(id);
      expect(res.status, id).toBe(404);
      expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Payment not found' });
    }
    expect(await resolutions()).toEqual([]);
  });

  it('needs a note, and takes nothing else', async () => {
    for (const body of [{}, { note: '' }, { note: '   ' }, { note: 'x'.repeat(501) }]) {
      const res = await resolve(flagged, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.details[0].path).toEqual(['note']);
    }
    expect((await resolve(flagged, { note: NOTE, amountPaise: 1 })).status).toBe(400);
    expect(await resolutions()).toEqual([]);
  });

  it('is for the Owner only', async () => {
    const tenant = await resolve(flagged, { note: NOTE }, await tokenOf(world.priya));
    expect(tenant.status).toBe(403);
    const path = `/api/v1/payments/${flagged}/resolve-capture-problem`;
    expect((await request(app).post(path).send({ note: NOTE })).status).toBe(401);
    expect(await resolutions()).toEqual([]);
  });

  // Run 10× on the real code and 10× without the condition in the update.
  it('R-resolve2: two at once, one wins and the other gets the 409', async () => {
    const answers = await Promise.all([
      resolve(flagged, { note: 'First' }),
      resolve(flagged, { note: 'Second' }),
    ]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    const won = answers.find((res) => res.status === 200)!;
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: flagged } });
    expect(stored.captureResolutionNote).toBe(won.body.payment.captureResolutionNote);
    expect((await resolutions()).map((row) => row.reason)).toEqual([stored.captureResolutionNote]);
  });
});

describe('after it', () => {
  it('a later report is still never applied, not even one that matches', async () => {
    await recordCash(world.owner, invoiceId, world.priya, 400_000); // what the Owner did about it
    await resolve(flagged);
    const before = await moneyRows();
    expect((await capture(flagged, { amountPaise: 400_000 })).outcome).toBe('MISMATCH');
    expect((await capture(flagged)).outcome).toBe('MISMATCH'); // ₹5,000, as ordered
    expect(await moneyRows()).toEqual(before);
  });

  it.each(['payer', 'roommate'])(
    'the portal shows an ordinary FAILED payment, without the note: the %s',
    async (who) => {
      const token = await tokenOf(who === 'payer' ? world.priya : world.arjun);
      const paths = [`/payments/${flagged}`, '/payments', `/invoices/${invoiceId}`];
      expect((await me(token, paths[0]!)).body.payment.status).toBe('NEEDS_CHECK');

      expect((await resolve(flagged)).status).toBe(200);
      const answers = [];
      for (const path of paths) {
        answers.push(await me(token, path));
      }
      const [own, list, page] = answers.map((res) => res.body);
      for (const payment of [own.payment, list.items[0], page.invoice.payments[0]]) {
        expect(payment).toMatchObject({
          id: flagged,
          status: 'FAILED',
          failureReason: null, // "Card declined" would still be wrong: money was taken
          appliedPaise: 0,
          creditedPaise: 0,
        });
      }
      const text = answers.map((res) => res.text).join();
      for (const secret of [NOTE, 'capture', 'Card declined', payIdOf(flagged)]) {
        expect(text).not.toContain(secret);
      }
    },
  );

  it('?captureProblem=true lists only what still needs the Owner', async () => {
    const second = await addPendingPayment(invoiceId, 200_000, world.arjun);
    await capture(second, { currency: 'USD' });
    const cash = await recordCash(world.owner, invoiceId, world.priya, 400_000);
    expect(await listIds('captureProblem=true')).toEqual([second, flagged]);

    await resolve(flagged);
    expect(await listIds('captureProblem=true')).toEqual([second]);
    expect(await listIds('captureProblem=false')).toEqual([cash, flagged]);
    expect(await listIds('')).toEqual([cash, second, flagged]);
  });
});

describe('lateCapture', () => {
  it('marks online money that came too late and became credit, and the filter finds it', async () => {
    // Given up on; the invoice was still free when the money came, so it took all of it.
    const fitted = await addPendingPayment(invoiceId, 300_000, world.priya);
    await fail(fitted);
    await capture(fitted);
    // Given up on; ₹7,000 was left, and by then the Owner had recorded ₹5,000 of it.
    const late = await addPendingPayment(invoiceId, 600_000, world.arjun);
    await fail(late);
    const cash = await recordCash(world.owner, invoiceId, world.priya, 500_000);
    await capture(late);
    // Too much in cash isn't late: the Owner typed it in.
    const extra = await recordCash(world.owner, invoiceId, world.priya, 100_000);
    const pending = await addPendingPayment(await addInvoice(world.home, 902), 1_000, world.priya);

    const rows = (await api(world.owner).get('/payments?method=RAZORPAY')).body.items;
    const marks = rows.map((row: { id: string; lateCapture: boolean; creditedPaise: number }) => [
      row.id,
      row.lateCapture,
      row.creditedPaise,
    ]);
    expect(marks).toEqual([
      [pending, false, 0],
      [late, true, 400_000],
      [fitted, false, 0],
      [flagged, false, 0],
    ]);
    const overpaid = await api(world.owner).get('/payments?method=BANK_TRANSFER&limit=1');
    expect(overpaid.body.items[0]).toMatchObject({
      id: extra,
      creditedPaise: 100_000,
      lateCapture: false,
    });

    expect(await listIds('lateCapture=true')).toEqual([late]);
    expect(await listIds('lateCapture=false&internal=false')).toEqual([
      pending,
      extra,
      cash,
      fitted,
      flagged,
    ]);
    const bad = await api(world.owner).get('/payments?lateCapture=maybe');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toEqual(['lateCapture']);
  });
});
