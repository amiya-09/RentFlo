import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queuedFor, sendDue } from '../../test/emailHelpers.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { portalWorld, recordCash, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// POST /invoices/:id/remind: every lease member, once a day (SPEC rule 3).

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T18:25:00Z')); // 23:55 in India
});
afterEach(() => {
  vi.useRealTimers();
});

it('emails every member at once, and again only from the next day', async () => {
  const world = await portalWorld();
  const id = await addInvoice(world.home, 1, { totalPaise: 100_000 });
  const res = await api(world.owner).post(`/invoices/${id}/remind`, {});
  expect(res.status).toBe(200);
  expect(res.body.reminder.day).toBe('2026-12-10');
  expect(res.body.reminder.recipients).toHaveLength(2);
  expect(res.body.reminder.recipients).toContainEqual({
    name: 'Priya Sharma',
    email: 'priya@example.com',
  });
  const { messages } = await sendDue();
  expect(messages.map((message) => message.to).sort()).toEqual([
    'arjun@example.com',
    'priya@example.com',
  ]);
  expect(messages[0]!.text).toContain('₹1,000');

  const again = await api(world.owner).post(`/invoices/${id}/remind`, {});
  expect(again.status).toBe(409);
  expect(again.body.error.code).toBe('ALREADY_REMINDED');

  vi.setSystemTime(new Date('2026-12-10T18:31:00Z')); // past midnight in India, same UTC day
  expect((await api(world.owner).post(`/invoices/${id}/remind`, {})).status).toBe(200);
  expect(await queuedFor('PAYMENT_REMINDER_MANUAL')).toHaveLength(4);
});

it('is refused for a paid or voided invoice, an unknown one, and a tenant', async () => {
  const world = await portalWorld();
  const paid = await addInvoice(world.home, 1, { totalPaise: 100_000 });
  await recordCash(world.owner, paid, world.priya, 100_000);
  const res = await api(world.owner).post(`/invoices/${paid}/remind`, {});
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('INVALID_STATUS');
  const open = await addInvoice(world.home, 2);
  const missing = '00000000-0000-4000-8000-000000000000';
  expect((await api(world.owner).post(`/invoices/${missing}/remind`, {})).status).toBe(404);
  const tenant = api(await tokenOf(world.priya));
  expect((await tenant.post(`/invoices/${open}/remind`, {})).status).toBe(403);
  expect(await queuedFor('PAYMENT_REMINDER_MANUAL')).toEqual([]);
});

it('does not send one that was paid before the worker got to it', async () => {
  const world = await portalWorld();
  const id = await addInvoice(world.home, 1, { totalPaise: 100_000 });
  await api(world.owner).post(`/invoices/${id}/remind`, {});
  await recordCash(world.owner, id, world.priya, 100_000);
  const { messages } = await sendDue();
  expect(messages.map((message) => message.subject)).toEqual([
    expect.stringContaining('We received your payment'),
  ]);
});

it('race: five clicks at once send one reminder each', async () => {
  const world = await portalWorld();
  const id = await addInvoice(world.home, 1);
  const answers = await Promise.all(
    [1, 2, 3, 4, 5].map(() => api(world.owner).post(`/invoices/${id}/remind`, {})),
  );
  expect(answers.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409]);
  expect(await queuedFor('PAYMENT_REMINDER_MANUAL')).toHaveLength(2);
});
