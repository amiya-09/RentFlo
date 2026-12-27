import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queueEmails } from '../../lib/emailQueue.js';
import { prisma } from '../../lib/prisma.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import { emailRows, queuedFor, sendDue } from '../../test/emailHelpers.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { leaseBody } from '../../test/leaseHelpers.js';
import { capture, fail } from '../../test/onlinePaymentHelpers.js';
import { portalWorld, recordCash, type PortalWorld } from '../../test/portalHelpers.js';
import { api, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';

// The emails invoices and payments leave in the queue, and the promise that comes with them: they
// can never make the payment or the invoice fail, or hold up anybody else's.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('../leases/leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});

const NOON = new Date('2026-12-10T06:30:00Z'); // 12:00 in India
const NEXT_NINE = new Date('2026-12-11T03:30:00Z');
const BOTH = ['arjun@example.com', 'priya@example.com'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOON);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const charge = (world: PortalWorld, leaseId = world.home) =>
  api(world.owner).post('/invoices', {
    leaseId,
    lines: [{ kind: 'OTHER', description: 'Repair', amountPaise: 100_000 }],
  });

async function draftFor(world: PortalWorld, tenantId: string) {
  const res = await api(world.owner).post(
    '/leases',
    leaseBody(world.f103, tenantId, { startDate: '2026-12-10', endDate: '2027-11-09' }),
  );
  expect(res.status).toBe(201);
  return res.body.lease.id as string;
}

// Every email row is refused by the database for as long as `work` runs.
async function whileEmailsAreRefused(work: () => Promise<void>) {
  await prisma.$executeRaw`
    ALTER TABLE "NotificationLog" ADD CONSTRAINT refuse_all CHECK ("createdAt" IS NULL) NOT VALID`;
  try {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await work();
  } finally {
    await prisma.$executeRaw`ALTER TABLE "NotificationLog" DROP CONSTRAINT refuse_all`;
  }
}

describe('a new invoice', () => {
  it('is announced to every member at the next 09:00', async () => {
    const world = await portalWorld();
    expect((await charge(world)).status).toBe(201);
    expect(await queuedFor('INVOICE_ISSUED')).toEqual(BOTH);
    expect((await emailRows())[0]).toMatchObject({ status: 'QUEUED', nextAttemptAt: NEXT_NINE });
    expect((await sendDue(NOON)).messages).toEqual([]);
    const { messages } = await sendDue(NEXT_NINE);
    expect(messages[0]!.subject).toBe(
      'New invoice INV-2026-000001: ₹1,000, due on 14 December 2026',
    );
  });

  it('is announced by the monthly job too', async () => {
    const world = await portalWorld();
    await runMonthlyBilling(NOON);
    const invoices = await prisma.invoice.findMany({ where: { leaseId: world.home } });
    expect(invoices).toHaveLength(1);
    expect(await queuedFor('INVOICE_ISSUED')).toEqual([...BOTH, 'meera@example.com'].sort());
  });

  it('is not announced if it was paid by then', async () => {
    const world = await portalWorld();
    const { body } = await charge(world);
    await recordCash(world.owner, body.invoice.id, world.priya, 100_000);
    const { run, messages } = await sendDue(NEXT_NINE);
    expect(run).toMatchObject({ sent: 1, skipped: 2 }); // only the receipt
    expect(messages[0]!.subject).toContain('We received your payment of ₹1,000');
  });

  it('leaves no email behind when issuing it fails', async () => {
    const world = await portalWorld();
    const res = await charge(world, world.old.replace(/.$/, '0'));
    expect(res.status).toBe(404);
    expect(await emailRows()).toEqual([]);
  });
});

describe('a payment', () => {
  it('sends the receipt to whoever paid, and only to them', async () => {
    const world = await portalWorld();
    const invoiceId = await addInvoice(world.home, 1, { totalPaise: 100_000 });
    await recordCash(world.owner, invoiceId, world.arjun, 150_000);
    expect(await queuedFor('PAYMENT_RECEIVED')).toEqual(['arjun@example.com']);
    const { messages } = await sendDue();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.subject).toBe('We received your payment of ₹1,500 (RCPT-2026-000001)');
    expect(messages[0]!.text).toContain('Kept as credit on your lease: ₹500');
  });

  it('sends one receipt when the Owner retries with the same request id', async () => {
    const world = await portalWorld();
    const invoiceId = await addInvoice(world.home, 1);
    const body = {
      method: 'CASH',
      amountPaise: 1000,
      paidOn: '2026-12-02',
      payerTenantId: world.priya,
      requestId: randomUUID(),
    };
    await api(world.owner).post(`/invoices/${invoiceId}/payments`, body);
    await api(world.owner).post(`/invoices/${invoiceId}/payments`, body);
    expect(await emailRows()).toHaveLength(1);
  });

  it('sends no receipt for one that was reversed in the meantime', async () => {
    const world = await portalWorld();
    const invoiceId = await addInvoice(world.home, 1);
    const paymentId = await recordCash(world.owner, invoiceId, world.priya, 1000);
    const reversed = await api(world.owner).post(`/payments/${paymentId}/reverse`, {
      reason: 'Wrong invoice',
    });
    expect(reversed.status).toBe(200);
    expect((await sendDue()).run).toMatchObject({ sent: 0, skipped: 1 });
  });
});

describe('an online payment', () => {
  async function pending(world: PortalWorld, amountPaise = 100_000) {
    const invoiceId = await addInvoice(world.home, 1, { totalPaise: 100_000 });
    return { invoiceId, id: await addPendingPayment(invoiceId, amountPaise, world.arjun) };
  }

  it('sends the payer one receipt, however often it is reported', async () => {
    const { id } = await pending(await portalWorld());
    await capture(id);
    await capture(id);
    expect((await emailRows()).map((row) => row.type)).toEqual(['PAYMENT_RECEIVED']);
    expect(await queuedFor('PAYMENT_RECEIVED')).toEqual(['arjun@example.com']);
  });

  it('tells the Owner when what arrived is not what was asked for, and no receipt goes out', async () => {
    const { id } = await pending(await portalWorld());
    expect(await capture(id, { amountPaise: 90_000 })).toMatchObject({ outcome: 'MISMATCH' });
    await capture(id, { amountPaise: 90_000 });
    const { messages } = await sendDue();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      to: 'owner@example.com',
      subject: 'An online payment needs you: INV-2026-000001',
    });
    expect(messages[0]!.text).toContain('Razorpay reports ₹900 captured');
  });

  it('tells the Owner when it came too late and became credit', async () => {
    const world = await portalWorld();
    const { id, invoiceId } = await pending(world);
    await fail(id);
    await recordCash(world.owner, invoiceId, world.priya, 100_000);
    await prisma.notificationLog.deleteMany();
    expect(await capture(id)).toMatchObject({ outcome: 'APPLIED', appliedPaise: 0 });
    const { messages } = await sendDue();
    expect(messages.map((message) => message.to).sort()).toEqual([
      'arjun@example.com',
      'owner@example.com',
    ]);
    expect(messages.find((m) => m.to.startsWith('owner'))!.text).toContain(
      '₹1,000 was kept as credit',
    );
  });
});

describe('an email that cannot be queued never stops the money', () => {
  it('records the payment, captures one and issues an invoice', async () => {
    const world = await portalWorld();
    const invoiceId = await addInvoice(world.home, 50, { totalPaise: 300_000 });
    const online = await addPendingPayment(invoiceId, 100_000, world.arjun);
    const flagged = await addPendingPayment(invoiceId, 100_000, world.arjun);
    await whileEmailsAreRefused(async () => {
      await recordCash(world.owner, invoiceId, world.priya, 100_000);
      expect(await capture(online)).toMatchObject({ outcome: 'APPLIED' });
      expect(await capture(flagged, { amountPaise: 1 })).toMatchObject({ outcome: 'MISMATCH' });
      expect((await charge(world)).status).toBe(201);
    });
    expect(await emailRows()).toEqual([]);
    expect(await prisma.payment.count({ where: { status: 'SUCCEEDED' } })).toBe(2);
    expect(await prisma.invoice.count({ where: { leaseId: world.home } })).toBe(2);
    await expectLedgerConsistent(world.home);
  });

  it('activates a lease with its deposit and rent invoices', async () => {
    const world = await portalWorld();
    const leaseId = await draftFor(world, world.meera);
    await whileEmailsAreRefused(async () => {
      expect((await api(world.owner).post(`/leases/${leaseId}/activate`, {})).status).toBe(200);
    });
    expect(await prisma.invoice.count({ where: { leaseId } })).toBe(2);
  });
});

// A transaction that has changed Arjun's address and not committed yet: it holds his Tenant row
// and, because `email` is unique, blocks every new row that points at his User.
async function whileArjunsEmailChanges(world: PortalWorld, during: () => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    const { userId } = (await lockTenantById(tx, world.arjun))!;
    await tx.user.update({ where: { id: userId }, data: { email: 'arjun.new@example.com' } });
    await during();
  });
}

describe('races with an email change', () => {
  it('R-mailpay: a payment that waits for it holds up nobody else', async () => {
    const world = await portalWorld();
    const shared = await addInvoice(world.home, 1, { totalPaise: 100_000 });
    const elsewhere = await addInvoice(world.other, 2, { totalPaise: 100_000 });
    const online = await addPendingPayment(shared, 100_000, world.arjun);

    let captured!: ReturnType<typeof track<Awaited<ReturnType<typeof capture>>>>;
    await whileArjunsEmailChanges(world, async () => {
      captured = track(capture(online));
      await wait(300);
      expect(captured.isDone()).toBe(false); // waiting for his User row
      // Meera's payment needs the same RECEIPT counter. It only gets through because the one
      // that waits hasn't taken it yet.
      const other = track(recordCash(world.owner, elsewhere, world.meera, 100_000));
      await wait(700);
      expect(other.isDone()).toBe(true);
      await other.promise;
    });
    expect(await captured.promise).toMatchObject({ outcome: 'APPLIED' });
    expect(await queuedFor('PAYMENT_RECEIVED')).toEqual([
      'arjun.new@example.com',
      'meera@example.com',
    ]);
    await expectLedgerConsistent(world.home);
  });

  it('R-mailbill: an invoice that waits for it holds up nobody else', async () => {
    const world = await portalWorld();
    let charged!: ReturnType<typeof track<Awaited<ReturnType<typeof charge>>>>;
    await whileArjunsEmailChanges(world, async () => {
      charged = track(charge(world));
      await wait(300);
      expect(charged.isDone()).toBe(false);
      const other = track(charge(world, world.other)); // needs the same INVOICE counter
      await wait(700);
      expect(other.isDone()).toBe(true);
      expect((await other.promise).status).toBe(201);
    });
    expect((await charged.promise).status).toBe(201);
    expect(await queuedFor('INVOICE_ISSUED')).toEqual([
      'arjun.new@example.com',
      'meera@example.com',
      'priya@example.com',
    ]);
  });

  it('R-mailact: an activation and an email change both finish, in either order', async () => {
    const world = await portalWorld();
    // The change first: the activation waits at the Tenant row.
    const first = await draftFor(world, world.arjun);
    let activation!: { promise: Promise<{ status: number }>; isDone: () => boolean };
    await whileArjunsEmailChanges(world, async () => {
      activation = track(api(world.owner).post(`/leases/${first}/activate`, {}));
      await wait(300);
      expect(activation.isDone()).toBe(false);
    });
    expect((await activation.promise).status).toBe(200);

    // The activation first, paused while it holds its locks: the change waits for it.
    const ended = await api(world.owner).post(`/leases/${first}/end`, {
      moveOutDate: '2026-12-10',
    });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    const second = await draftFor(world, world.arjun);
    const actual = await vi.importActual<typeof import('../leases/leases.locks.js')>(
      '../leases/leases.locks.js',
    );
    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), actual.lockLeaseForUpdate);
    activation = track(api(world.owner).post(`/leases/${second}/activate`, {}));
    await locked;
    const change = track(
      api(world.owner).post(`/tenants/${world.arjun}/email`, { email: 'arjun.last@example.com' }),
    );
    await wait(200);
    expect(change.isDone()).toBe(false);
    expect((await activation.promise).status).toBe(200);
    expect((await change.promise).status).toBe(200);

    // Queued before the change, sent after it: to the new address.
    await prisma.notificationLog.updateMany({ data: { nextAttemptAt: NOON } });
    const { messages } = await sendDue(NOON);
    const invoices = messages.filter((message) => message.subject.startsWith('New invoice'));
    expect(invoices.length).toBeGreaterThan(0);
    expect(new Set(invoices.map((message) => message.to))).toEqual(
      new Set(['arjun.last@example.com']),
    );
  });

  it('twenty payments at once each leave one receipt', async () => {
    const world = await portalWorld();
    const invoiceId = await addInvoice(world.home, 1, { totalPaise: 2_000_000 });
    const elsewhere = await addInvoice(world.other, 2, { totalPaise: 2_000_000 });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? recordCash(world.owner, invoiceId, i % 4 === 0 ? world.priya : world.arjun, 1000)
          : recordCash(world.owner, elsewhere, world.meera, 1000),
      ),
    );
    expect(await emailRows('PAYMENT_RECEIVED')).toHaveLength(20);
    await expectLedgerConsistent(world.home);
  });
});

it('the same email is queued once, even by two transactions at once', async () => {
  const world = await portalWorld();
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
  const email = { userId, type: 'ANNOUNCEMENT', dedupeKey: 'one' } as const;
  const counts = await Promise.all([1, 2, 3].map(() => queueEmails(prisma, [email])));
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
});
