import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { freshOwner, moneyWorld } from '../../test/analyticsHelpers.js';
import { addPendingPayment } from '../../test/invoiceHelpers.js';
import { tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { entityFor, messageOf, PERSONAL, post } from '../../test/webhookHelpers.js';

// GET /webhook-events and POST /webhook-events/:id/resolve (group H).

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function list(query = '') {
  const res = await api(await freshOwner()).get(`/webhook-events${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items;
}

async function resolve(id: string, note = 'Refunded in the dashboard') {
  return api(await freshOwner()).post(`/webhook-events/${id}/resolve`, { note });
}

// One message we act on, one for the wrong amount, and one about an order that isn't ours.
async function threeMessages() {
  const { rent, priya } = await moneyWorld();
  const fine = await addPendingPayment(await rent('2026-11'), 1_500_000, priya);
  const wrong = await addPendingPayment(await rent('2026-12'), 1_500_000, priya);
  await post(messageOf('payment.captured', await entityFor(fine)));
  await post(messageOf('payment.captured', await entityFor(wrong, { amount: 1 })));
  await post(
    messageOf('payment.captured', await entityFor(fine, { id: 'pay_other', order_id: 'order_x' })),
  );
  return { priya, fine, wrong };
}

describe('GET /webhook-events', () => {
  it('lists them newest first, with the problem, Razorpay’s ids and our payment', async () => {
    const { fine, wrong } = await threeMessages();
    const items = await list();
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      eventType: 'payment.captured',
      processedAt: null,
      error: 'No payment of ours has order order_x.',
      razorpay: { orderId: 'order_x', paymentId: 'pay_other', refundId: null },
      payment: null,
      resolved: null,
      allowedActions: ['RESOLVE'],
    });
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: wrong },
      include: { invoice: true },
    });
    expect(items[1]).toMatchObject({
      error: expect.stringContaining('₹'),
      payment: {
        id: wrong,
        status: payment.status,
        invoice: { id: payment.invoiceId, number: payment.invoice.number },
        leaseId: payment.invoice.leaseId,
      },
    });
    expect(items[2]).toMatchObject({ error: null, payment: { id: fine }, allowedActions: [] });
    // Not the stored message, and nobody's email or phone.
    const all = JSON.stringify(items);
    expect(all).not.toContain('payload');
    for (const value of Object.values(PERSONAL)) {
      expect(all).not.toContain(value);
    }
  });

  it('open=true is what still needs a look, open=false the rest', async () => {
    await threeMessages();
    const open = await list('?open=true');
    expect(open).toHaveLength(2);
    expect((await resolve(open[0].id)).status).toBe(200);
    expect((await list('?open=true')).map((e: { id: string }) => e.id)).toEqual([open[1].id]);
    expect(await list('?open=false')).toHaveLength(2);
    expect(await list('?limit=1')).toHaveLength(1);
    expect((await api(await freshOwner()).get('/webhook-events?open=maybe')).status).toBe(400);
  });
});

describe('POST /webhook-events/:id/resolve', () => {
  it('keeps who, when and what was done, and changes nothing else', async () => {
    const { wrong } = await threeMessages();
    const before = await prisma.payment.findUniqueOrThrow({ where: { id: wrong } });
    const [event] = await list('?open=true');
    const res = await resolve(event.id, '  Asked the bank  ');
    expect(res.status).toBe(200);
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    expect(res.body.event).toMatchObject({
      id: event.id,
      error: event.error, // still says what was wrong
      resolved: {
        at: expect.any(String),
        by: { id: owner.id, name: owner.name },
        note: 'Asked the bank',
      },
      allowedActions: [],
    });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: wrong } })).toEqual(before);
  });

  it('once only, also for two clicks at once', async () => {
    await threeMessages();
    const [event] = await list('?open=true');
    const both = await Promise.all([resolve(event.id, 'One'), resolve(event.id, 'Two')]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
    const again = await resolve(event.id, 'Three');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATUS');
    const winner = both.find((res) => res.status === 200)!;
    expect((await list('?open=false'))[0].resolved.note).toBe(winner.body.event.resolved.note);
  });

  it('refuses a message with no problem, an unknown one, and no note', async () => {
    await threeMessages();
    const fine = (await list('?open=false'))[0];
    const res = await resolve(fine.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('no problem');
    expect((await resolve(randomUUID())).status).toBe(404);
    expect((await resolve('1')).status).toBe(404);
    const [open] = await list('?open=true');
    const noNote = await resolve(open.id, ' ');
    expect(noNote.status).toBe(400);
    expect(noNote.body.error.details[0].path).toEqual(['note']);
  });
});

describe('who may', () => {
  it('a tenant is refused both; so is nobody', async () => {
    const { priya } = await threeMessages();
    const [event] = await list('?open=true');
    const tenant = api(await tokenOf(priya));
    expect((await tenant.get('/webhook-events')).status).toBe(403);
    expect((await tenant.post(`/webhook-events/${event.id}/resolve`, { note: 'x' })).status).toBe(
      403,
    );
    expect((await api('nonsense').get('/webhook-events')).status).toBe(401);
    expect(await list('?open=true')).toHaveLength(2);
  });
});

describe('WebhookEvent_resolved (the database itself)', () => {
  it('all three together, and only on an event with a problem', async () => {
    const insert = (row: object) =>
      prisma.webhookEvent.create({
        data: { provider: 'RAZORPAY', eventId: randomUUID(), eventType: 'x', payload: {}, ...row },
      });
    const who = { resolvedByUserId: randomUUID() };
    const [error, resolvedAt, resolutionNote] = ['Odd', new Date(), 'Done'];
    for (const row of [
      { error, resolvedAt },
      { error, resolvedAt, resolutionNote },
      { error, resolvedAt, ...who },
      { error, resolutionNote, ...who },
      { resolvedAt, resolutionNote, ...who },
    ]) {
      await expect(insert(row)).rejects.toThrow('WebhookEvent_resolved');
    }
    await insert({ error, resolvedAt, resolutionNote, ...who });
  });
});
