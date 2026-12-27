import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { mailer } from '../lib/mailer.js';
import { razorpay } from '../lib/razorpay.js';
import { getSummary } from '../modules/analytics/analytics.service.js';
import { getDashboard } from '../modules/dashboard/dashboard.service.js';
import { addMonths, firstDayOfMonth, todayIn } from '../lib/dates.js';
import { expectLedgerConsistent } from '../test/invoiceHelpers.js';
import { whyNot, writeDemo } from './demo.js';
import { replaceOutside } from './outside.js';
import { TIME_ZONE } from './story.js';

// Demo data goes through the real API, so a story the app would refuse fails here. It has to
// work on whatever day somebody runs it, so it's written as if on several awkward ones.

const RealDate = Date;

beforeEach(() => {
  // Eight months of the worker's messages.
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const write = (now: string) =>
  writeDemo({ nodeEnv: 'test', password: 'a demo password', now: new Date(now) });

// How often each value of a column occurs, by value.
async function valuesOf(table: string, column: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<{ value: string }[]>(
    `SELECT DISTINCT "${column}"::text AS value FROM "${table}" WHERE "${column}" IS NOT NULL ORDER BY 1`,
  );
  return rows.map(({ value }) => value);
}

describe('the demo, whatever day it is', () => {
  it.each([
    ['at the end of a long month', '2026-03-31T18:00:00+05:30'],
    ['just after midnight on the 1st', '2026-07-01T00:10:00+05:30'],
    ['on the 1st of March, after a short month', '2026-03-01T12:00:00+05:30'],
    ['on a leap day', '2024-02-29T12:00:00+05:30'],
    ['early on the 5th, the day rent is due', '2026-01-05T08:00:00+05:30'],
  ])('%s', { timeout: 60_000 }, async (_when, now) => {
    await write(now);

    // Every area has something in every state a screen can show.
    expect(await valuesOf('Lease', 'status')).toEqual([
      ...['ACTIVE', 'CANCELLED', 'DRAFT', 'ENDED', 'NOTICE'],
    ]);
    expect(await valuesOf('Lease', 'endReason')).toEqual(['BACKED_OUT', 'MOVED_OUT', 'RENEWED']);
    expect(await valuesOf('Invoice', 'status')).toEqual([
      ...['CLOSED', 'ISSUED', 'PAID', 'PARTIALLY_PAID', 'VOID'],
    ]);
    expect(await valuesOf('Payment', 'method')).toEqual([
      ...['BANK_TRANSFER', 'CASH', 'CREDIT', 'DEPOSIT_ADJUSTMENT', 'RAZORPAY', 'UPI_DIRECT'],
    ]);
    expect(await valuesOf('Payment', 'status')).toEqual(['FAILED', 'REVERSED', 'SUCCEEDED']);
    expect(await valuesOf('Deposit', 'status')).toEqual([
      ...['HELD', 'IN_SETTLEMENT', 'PENDING', 'SETTLED'],
    ]);
    expect(await valuesOf('MaintenanceRequest', 'status')).toEqual([
      ...['CANCELLED', 'CLOSED', 'IN_PROGRESS', 'OPEN', 'RESOLVED'],
    ]);
    expect(await valuesOf('NotificationLog', 'status')).toEqual(
      expect.arrayContaining(['FAILED', 'SENT']),
    );
    expect(await valuesOf('RazorpayRefund', 'state')).toEqual(['PROCESSED']);
    for (const count of [
      prisma.building.count({ where: { archivedAt: { not: null } } }),
      prisma.flat.count({ where: { archivedAt: { not: null } } }),
      prisma.tenant.count({ where: { archivedAt: { not: null } } }),
      prisma.user.count({ where: { role: 'TENANT', passwordHash: null } }), // still invited
      prisma.expense.count({ where: { voidedAt: { not: null } } }),
      prisma.announcement.count({ where: { publishedAt: null } }),
      prisma.announcement.count({ where: { archivedAt: { not: null } } }),
      prisma.document.count({ where: { visibleToTenant: true } }),
      prisma.webhookEvent.count({ where: { eventType: 'payment.failed' } }),
      prisma.webhookEvent.count({ where: { resolvedAt: { not: null } } }),
      prisma.creditTransaction.count({ where: { type: 'CREDIT_NOTE' } }),
    ]) {
      expect(await count).toBeGreaterThan(0);
    }

    // The money adds up: each lease's ledgers, and cash with income in every month.
    for (const { id } of await prisma.lease.findMany({ select: { id: true } })) {
      await expectLedgerConsistent(id);
    }
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    const today = todayIn(TIME_ZONE, new Date());
    let received = 0;
    for (let ago = 8; ago >= 0; ago -= 1) {
      const month = addMonths(firstDayOfMonth(today), -ago);
      const { cash, income, heldChange } = await getSummary({ month });
      expect(cash.receivedPaise - cash.refundedPaise).toBe(
        income.totalPaise + heldChange.creditPaise + heldChange.depositsPaise,
      );
      received += cash.receivedPaise;
    }
    expect(received).toBeGreaterThan(0);
    const { counts } = await getDashboard({ expiringWithinDays: 30 });
    expect(counts).toMatchObject({
      leasesExpiring: expect.any(Number),
      captureProblems: 1,
      depositsInSettlement: 1,
      openMaintenance: 3,
      unfinishedRefunds: 0,
    });
    expect(counts.leasesExpiring).toBeGreaterThan(0);
    expect(counts.overdueInvoices).toBeGreaterThan(0);
    expect(counts.webhookProblems).toBeGreaterThan(0);

    // Nothing the worker would ask the real Razorpay about afterwards: it doesn't know these
    // made-up orders. It asks about waiting payments, and for a week about failed ones.
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    expect(
      await prisma.payment.count({
        where: {
          OR: [{ status: 'PENDING' }, { status: 'FAILED', createdAt: { gte: weekAgo } }],
        },
      }),
    ).toBe(0);
    // Nothing is dated after the moment it was written for.
    const newest = await prisma.auditLog.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    expect(newest.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);

    // Only made-up addresses.
    expect(
      await prisma.user.count({ where: { NOT: { email: { endsWith: '@example.com' } } } }),
    ).toBe(0);
  });
});

describe('where it refuses to run', () => {
  it('in production, and when NODE_ENV is missing or something else', async () => {
    for (const nodeEnv of ['production', undefined, '', 'staging']) {
      await expect(
        writeDemo({ nodeEnv, password: 'a demo password', now: new Date() }),
      ).rejects.toThrow('only for development');
    }
    expect(await prisma.user.count()).toBe(0);
  });

  it.each([
    [
      'the Owner',
      () => prisma.user.create({ data: { name: 'O', email: 'o@x.in', role: 'OWNER' } }),
    ],
    ['only a counter', () => prisma.counter.create({ data: { key: 'INVOICE:2026', value: 1 } })],
  ])('on a database with data in it, even %s', async (_what, add) => {
    await add();
    await expect(write('2026-12-27T12:00:00+05:30')).rejects.toThrow('already has data');
    expect(await prisma.building.count()).toBe(0);
  });

  it('is fine with an empty one in development', async () => {
    expect(await whyNot('development')).toBeNull();
  });
});

describe('the outside world while it runs', () => {
  it('is out of reach, and back afterwards', async () => {
    const before = { fetch: globalThis.fetch, ...razorpay, ...mailer };
    const outside = replaceOutside();
    expect(() => fetch('https://api.razorpay.com/v1/orders')).toThrow('never talks to other');
    expect(razorpay.createOrder).not.toBe(before.createOrder);
    expect(mailer.send).not.toBe(before.send);
    outside.restore();
    expect({ fetch: globalThis.fetch, ...razorpay, ...mailer }).toEqual(before);
    expect(globalThis.Date).toBe(RealDate);
  });

  it('is put back when a step fails', async () => {
    const { fetch } = globalThis;
    vi.spyOn(prisma.appSettings, 'create').mockRejectedValueOnce(new Error('the disk is full'));
    await expect(write('2026-12-27T12:00:00+05:30')).rejects.toThrow('the disk is full');
    expect(globalThis.fetch).toBe(fetch);
    expect(globalThis.Date).toBe(RealDate);
  });
});
