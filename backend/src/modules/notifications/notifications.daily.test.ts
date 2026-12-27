import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { emailRows, queuedFor, sendDue } from '../../test/emailHelpers.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { portalWorld, primary } from '../../test/portalHelpers.js';
import { runDailyEmails } from './notifications.daily.js';

// SPEC rule 3: reminders on the due date, +3 and +7, to every member, at 09:00, only while money
// is owed; and the Owner's morning emails.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NINE = new Date('2026-12-10T03:30:00Z'); // 09:00 on 10 December in India
const TODAY = fromDateOnly('2026-12-10');
const daysAgo = (days: number) => toDateOnly(addDays(TODAY, -days));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NINE);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// portalWorld's `home` lease ends on 31 December, which is worth an email of its own.
async function worldWithLongLease() {
  const world = await portalWorld();
  await prisma.lease.update({
    where: { id: world.home },
    data: { endDate: fromDateOnly('2027-12-31') },
  });
  return world;
}

describe('reminders', () => {
  it('go to every member on the due date, 3 and 7 days after it, and on no other day', async () => {
    const { home } = await portalWorld();
    for (let days = -1; days <= 9; days += 1) {
      await addInvoice(home, days + 2, { dueDate: daysAgo(days) });
    }
    expect(await runDailyEmails(NINE)).toMatchObject({ ran: true, reminders: 6 });
    const both = ['arjun@example.com', 'priya@example.com'];
    expect(await queuedFor('PAYMENT_DUE_TODAY')).toEqual(both);
    expect(await queuedFor('PAYMENT_OVERDUE_3')).toEqual(both);
    expect(await queuedFor('PAYMENT_OVERDUE_7_FINAL')).toEqual(both);

    const { messages } = await sendDue(NINE);
    const subjects = messages.map((message) => message.subject);
    expect(subjects).toContain('Reminder: ₹10,000 is due today (INV-2026-000002)');
    expect(subjects).toContain('Reminder: ₹10,000 is 3 days overdue (INV-2026-000005)');
    expect(subjects).toContain('Final reminder: ₹10,000 is 7 days overdue (INV-2026-000009)');
  });

  it('wait for 09:00, catch up later the same day, and go out once', async () => {
    const { home } = await worldWithLongLease();
    await addInvoice(home, 1, { dueDate: '2026-12-10' });
    expect(await runDailyEmails(new Date(NINE.getTime() - 1))).toEqual({ ran: false });
    const evening = new Date('2026-12-10T14:00:00Z');
    expect(await runDailyEmails(evening)).toMatchObject({ reminders: 2 });
    expect(await runDailyEmails(evening)).toMatchObject({ reminders: 0 });
    expect(await emailRows()).toHaveLength(2);
  });

  it("follow the Owner's time zone", async () => {
    await prisma.appSettings.create({
      data: { businessName: 'B', businessAddress: 'A', timezone: 'America/New_York' },
    });
    const { home } = await portalWorld();
    await addInvoice(home, 1, { dueDate: '2026-12-10' });
    expect(await runDailyEmails(NINE)).toMatchObject({
      ran: true,
      day: '2026-12-09',
      reminders: 0,
    });
    expect(await runDailyEmails(new Date('2026-12-10T14:00:00Z'))).toMatchObject({ reminders: 2 });
  });

  it('leave out invoices that owe nothing', async () => {
    const { home } = await worldWithLongLease();
    await addInvoice(home, 1, { dueDate: '2026-12-10', status: 'PAID' });
    await addInvoice(home, 2, { dueDate: '2026-12-10', status: 'VOID' });
    await addInvoice(home, 3, { dueDate: '2026-12-10', status: 'PARTIALLY_PAID' });
    await runDailyEmails(NINE);
    const rows = await emailRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.invoiceId)).size).toBe(1);
  });

  it('send one email, not two, when the invoice is announced on its due date', async () => {
    const { home, priya } = await portalWorld();
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    const announced = async (n: number, createdAt: Date) => {
      const invoiceId = await addInvoice(home, n, { dueDate: '2026-12-10' });
      await prisma.notificationLog.create({
        data: { userId, type: 'INVOICE_ISSUED', dedupeKey: `issued-${n}`, invoiceId, createdAt },
      });
      return invoiceId;
    };
    await announced(1, new Date('2026-12-09T12:00:00Z')); // announced this morning
    const earlier = await announced(2, new Date('2026-12-08T12:00:00Z')); // yesterday morning
    await runDailyEmails(NINE);
    const rows = await emailRows('PAYMENT_DUE_TODAY');
    expect(new Set(rows.map((row) => row.invoiceId))).toEqual(new Set([earlier]));
  });
});

describe("the Owner's morning", () => {
  it('lists every overdue invoice on a day a final reminder goes out, once', async () => {
    const { home, other } = await worldWithLongLease();
    await addInvoice(home, 1, { dueDate: daysAgo(20), totalPaise: 500_000 });
    await addInvoice(other, 2, { dueDate: daysAgo(1), totalPaise: 300_000 });
    expect(await runDailyEmails(NINE)).toMatchObject({ ownerEmails: 0 });
    await addInvoice(other, 3, { dueDate: daysAgo(7), status: 'PARTIALLY_PAID' });
    expect(await runDailyEmails(NINE)).toMatchObject({ ownerEmails: 1 });
    expect(await runDailyEmails(NINE)).toMatchObject({ ownerEmails: 0 });

    const { messages } = await sendDue(NINE);
    const digest = messages.find((message) => message.to === 'owner@example.com')!;
    expect(digest.subject).toBe('3 overdue invoices, ₹13,000 in all');
    expect(digest.text).toContain(
      'INV-2026-000003  ₹5,000  7 days overdue  Meera Nair, flat 102, Sunrise Apartments',
    );
  });

  it('announces a lease ending within 30 days once, unless it is being renewed', async () => {
    const { f103, f104, meera } = await portalWorld();
    // portalWorld's `home` ends on 31 December and `other` ended its term on 30 November.
    const far = { startDate: '2026-02-10', endDate: '2027-01-10' };
    await addLeaseWithRoster(f103, 'ACTIVE', [primary(meera)], far); // 31 days
    const renewed = await addLeaseWithRoster(f104, 'ACTIVE', [primary(meera)], {
      endDate: '2026-12-20',
    });
    await addLeaseWithRoster(f104, 'DRAFT', [primary(meera)], {
      startDate: '2026-12-21',
      endDate: '2027-11-20',
      previousLeaseId: renewed,
    });
    expect(await runDailyEmails(NINE)).toMatchObject({ ownerEmails: 1 });
    expect(await runDailyEmails(NINE)).toMatchObject({ ownerEmails: 0 });
    const { messages } = await sendDue(NINE);
    expect(messages.map((message) => message.subject)).toEqual([
      'Lease ending on 31 December 2026: flat 101, Sunrise Apartments',
    ]);
    // The next morning flat 103 comes into the 30 days.
    const tomorrow = addDays(NINE, 1);
    expect(await runDailyEmails(tomorrow)).toMatchObject({ ownerEmails: 1 });
  });

  it('says when a last day has passed and the lease is still open, but not once it is ended', async () => {
    const { f103, meera } = await portalWorld();
    const notice = { startDate: '2026-01-01', endDate: '2027-11-30' };
    const lease = await addLeaseWithRoster(f103, 'NOTICE', [primary(meera)], {
      ...notice,
      moveOutDate: '2026-12-09',
    });
    await runDailyEmails(NINE);
    const [row] = await emailRows('MOVE_OUT_PASSED');
    expect(row).toMatchObject({ data: { leaseId: lease }, user: { email: 'owner@example.com' } });
    await prisma.lease.update({
      where: { id: lease },
      data: { status: 'ENDED', endedAt: NINE, endReason: 'MOVED_OUT' },
    });
    await sendDue(NINE);
    expect((await emailRows('MOVE_OUT_PASSED'))[0]).toMatchObject({
      status: 'SKIPPED',
      error: 'The lease is ENDED now.',
    });
  });

  it('works before there is an Owner', async () => {
    await createUser();
    expect(await runDailyEmails(NINE)).toMatchObject({ ran: true, ownerEmails: 0 });
  });
});
