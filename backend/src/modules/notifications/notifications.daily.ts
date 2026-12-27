import type { Prisma } from '../../../generated/prisma/client.js';
import type { NotificationType } from '../../../generated/prisma/enums.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { addDays, instantAt, toDateOnly, todayIn } from '../../lib/dates.js';
import { queueEmails, type QueuedEmail } from '../../lib/emailQueue.js';
import { prisma } from '../../lib/prisma.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { EMAIL_HOUR } from './notifications.queue.js';

// The morning's emails (SPEC rule 3, ARCHITECTURE §4.2): rent reminders to every lease member,
// and to the Owner what needs them. A plain function, as runMonthlyBilling; the worker calls it
// every 10 minutes and whenever it starts.
//
// It may run as often as it likes: before 09:00 it does nothing, and after that each email's
// unique key means only the first run queues it. So a worker that was down at 09:00 catches up
// the same day. A day missed altogether stays missed: nobody gets a pile of old reminders.

// On the due date, and 3 and 7 days after it. Then never again by itself.
const REMINDERS = [
  { type: 'PAYMENT_DUE_TODAY', daysAfterDue: 0 },
  { type: 'PAYMENT_OVERDUE_3', daysAfterDue: 3 },
  { type: 'PAYMENT_OVERDUE_7_FINAL', daysAfterDue: 7 },
] as const satisfies readonly { type: NotificationType; daysAfterDue: number }[];

const DIGEST_DAYS_AFTER_DUE = 7;
const EXPIRY_NOTICE_DAYS = 30;

export type DailyRun =
  { ran: false } | { ran: true; day: string; reminders: number; ownerEmails: number };

async function reminders(today: Date, timezone: string): Promise<QueuedEmail[]> {
  const emails: QueuedEmail[] = [];
  for (const { type, daysAfterDue } of REMINDERS) {
    const invoices = await prisma.invoice.findMany({
      where: {
        status: { in: [...UNPAID_INVOICE_STATUSES] },
        dueDate: addDays(today, -daysAfterDue),
        // An invoice due the day it's announced gets one email that morning, not two: skipped if
        // its new-invoice email was queued since yesterday's 09:00, which means it goes out today.
        ...(daysAfterDue === 0 && {
          notifications: {
            none: {
              type: 'INVOICE_ISSUED',
              createdAt: { gt: instantAt(timezone, addDays(today, -1), EMAIL_HOUR) },
            },
          },
        }),
      },
      select: {
        id: true,
        lease: { select: { tenants: { select: { tenant: { select: { userId: true } } } } } },
      },
      orderBy: { id: 'asc' },
    });
    for (const { id, lease } of invoices) {
      for (const { tenant } of lease.tenants) {
        emails.push({
          userId: tenant.userId,
          type,
          dedupeKey: `INVOICE:${id}:${type}:${tenant.userId}`,
          invoiceId: id,
        });
      }
    }
  }
  return emails;
}

async function ownerEmails(today: Date, ownerId: string): Promise<QueuedEmail[]> {
  const emails: QueuedEmail[] = [];
  // The digest goes out on a day some invoice becomes 7 days late, and lists every late one.
  const finalReminders = await prisma.invoice.count({
    where: {
      status: { in: [...UNPAID_INVOICE_STATUSES] },
      dueDate: addDays(today, -DIGEST_DAYS_AFTER_DUE),
    },
  });
  if (finalReminders > 0) {
    emails.push({
      userId: ownerId,
      type: 'OWNER_OVERDUE_DIGEST',
      dedupeKey: `OWNER:${ownerId}:OWNER_OVERDUE_DIGEST:${toDateOnly(today)}`,
    });
  }
  // The key holds the date, so a lease gets another email only if that date changes. A range
  // rather than "exactly 30 days", so a day the worker was down isn't lost.
  const about = async (
    type: 'LEASE_EXPIRING' | 'MOVE_OUT_PASSED',
    where: Prisma.LeaseWhereInput,
  ) => {
    const leases = await prisma.lease.findMany({
      where,
      select: { id: true, endDate: true, moveOutDate: true },
      orderBy: { id: 'asc' },
    });
    for (const lease of leases) {
      const day = type === 'LEASE_EXPIRING' ? lease.endDate : (lease.moveOutDate ?? lease.endDate);
      emails.push({
        userId: ownerId,
        type,
        dedupeKey: `LEASE:${lease.id}:${type}:${toDateOnly(day)}`,
        data: { leaseId: lease.id },
      });
    }
  };
  await about('LEASE_EXPIRING', {
    status: 'ACTIVE',
    endDate: { gte: today, lte: addDays(today, EXPIRY_NOTICE_DAYS) },
    renewals: { none: { status: { not: 'CANCELLED' } } }, // already being renewed
  });
  await about('MOVE_OUT_PASSED', { status: 'NOTICE', moveOutDate: { lt: today } });
  return emails;
}

export async function runDailyEmails(now: Date): Promise<DailyRun> {
  const { timezone } = await readBillingSettings(prisma);
  const today = todayIn(timezone, now);
  if (now < instantAt(timezone, today, EMAIL_HOUR)) {
    return { ran: false };
  }
  const owner = await prisma.user.findFirst({ where: { role: 'OWNER' }, select: { id: true } });
  const run = {
    ran: true,
    day: toDateOnly(today),
    reminders: await queueEmails(prisma, await reminders(today, timezone)),
    ownerEmails: owner === null ? 0 : await queueEmails(prisma, await ownerEmails(today, owner.id)),
  } as const;
  if (run.reminders + run.ownerEmails > 0) {
    console.log('Daily emails queued', run);
  }
  return run;
}
