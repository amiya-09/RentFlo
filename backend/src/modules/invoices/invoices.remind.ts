import { AppError, notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import { queueEmails } from '../../lib/emailQueue.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import { UNPAID_INVOICE_STATUSES } from './invoices.rules.js';

// POST /invoices/:id/remind (SPEC rule 3): the Owner sends every lease member a reminder, at most
// once per invoice and day. Not audited: the email rows say when and to whom.
//
// No lock. The day is part of each email's unique key, so of two clicks at the same moment one
// queues the emails and the other finds them there. And if the invoice is paid a second later,
// the worker reads it again before it sends.

export interface ReminderResult {
  reminder: {
    day: string; // YYYY-MM-DD, the Owner's today: no other one until tomorrow
    recipients: { name: string; email: string }[];
  };
}

export async function remindInvoice(invoiceId: string): Promise<ReminderResult> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      number: true,
      status: true,
      lease: {
        select: {
          tenants: {
            select: {
              tenant: { select: { user: { select: { id: true, name: true, email: true } } } },
            },
          },
        },
      },
    },
  });
  if (!invoice) {
    throw notFound('Invoice');
  }
  const unpaid: readonly string[] = UNPAID_INVOICE_STATUSES;
  if (!unpaid.includes(invoice.status)) {
    throw new AppError(
      409,
      `${invoice.number} is ${invoice.status}, so there's nothing to remind anybody about.`,
      'INVALID_STATUS',
    );
  }
  const day = toDateOnly(await ownerToday(prisma));
  const users = invoice.lease.tenants.map(({ tenant }) => tenant.user);
  const queued = await queueEmails(
    prisma,
    users.map((user) => ({
      userId: user.id,
      type: 'PAYMENT_REMINDER_MANUAL',
      dedupeKey: `INVOICE:${invoiceId}:PAYMENT_REMINDER_MANUAL:${day}:${user.id}`,
      invoiceId,
    })),
  );
  if (queued === 0) {
    throw new AppError(
      409,
      `A reminder for ${invoice.number} was already sent today. You can send another one tomorrow.`,
      'ALREADY_REMINDED',
    );
  }
  return {
    reminder: { day, recipients: users.map(({ name, email }) => ({ name, email })) },
  };
}
