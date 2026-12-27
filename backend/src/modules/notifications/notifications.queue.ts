import type { Prisma } from '../../../generated/prisma/client.js';
import type { ActorType } from '../../../generated/prisma/enums.js';
import { addDays, instantAt, todayIn } from '../../lib/dates.js';
import { queueEmails } from '../../lib/emailQueue.js';
import { attempt } from '../../lib/savepoint.js';
import { householdUserIds } from '../maintenance/maintenance.household.js';

// The email rows that money writes leave behind: a new invoice, a payment that arrived, an online
// payment the Owner has to look at (SPEC rule 3, ARCHITECTURE §4.3).
//
// Two rules, because they run inside money transactions:
// 1. An email row can never make the payment or the invoice fail: each is written in `attempt`,
//    which undoes only the email if anything goes wrong.
// 2. A row's foreign key locks its recipient's User row (KEY SHARE), and that waits while the
//    recipient's email address is being changed. So the callers lock the recipients first,
//    before they take a Counter that every other payment is queueing for (ARCHITECTURE §1).

// Reminders and new-invoice emails go out at 09:00 in the Owner's time zone (SPEC rule 3).
export const EMAIL_HOUR = 9;

// The next 09:00: today's if it's still to come.
export function nextEmailTime(timezone: string, now: Date): Date {
  const today = todayIn(timezone, now);
  const morning = instantAt(timezone, today, EMAIL_HOUR);
  return now <= morning ? morning : instantAt(timezone, addDays(today, 1), EMAIL_HOUR);
}

interface UserId {
  id: string;
}

// The logins of everybody on the lease, locked against a change of address. PRECONDITION: the
// caller holds the Lease, so the roster can't change.
export async function lockLeaseRecipients(
  tx: Prisma.TransactionClient,
  leaseId: string,
): Promise<string[]> {
  const rows = await tx.$queryRaw<UserId[]>`
    SELECT u.id FROM "User" u
    JOIN "Tenant" t ON t."userId" = u.id
    JOIN "LeaseTenant" m ON m."tenantId" = t.id
    WHERE m."leaseId" = ${leaseId}::uuid
    ORDER BY u.id
    FOR KEY SHARE OF u`;
  return rows.map((row) => row.id);
}

export async function lockTenantRecipient(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<string | null> {
  const rows = await tx.$queryRaw<UserId[]>`
    SELECT u.id FROM "User" u JOIN "Tenant" t ON t."userId" = u.id
    WHERE t.id = ${tenantId}::uuid
    FOR KEY SHARE OF u`;
  return rows[0]?.id ?? null;
}

// "You have a new invoice", to every member at the next 09:00. If credit or a payment has paid
// it by then, the worker skips it.
export async function queueInvoiceIssued(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  userIds: string[],
  timezone: string,
): Promise<void> {
  await attempt(tx, 'queue the new-invoice emails', () =>
    queueEmails(
      tx,
      userIds.map((userId) => ({
        userId,
        type: 'INVOICE_ISSUED',
        dedupeKey: `INVOICE:${invoiceId}:INVOICE_ISSUED:${userId}`,
        invoiceId,
        notBefore: nextEmailTime(timezone, new Date()),
      })),
    ),
  );
}

// The receipt, to whoever paid, right away.
export async function queueReceipt(
  tx: Prisma.TransactionClient,
  payment: { id: string; invoiceId: string },
  userId: string | null,
): Promise<void> {
  if (userId === null) {
    return;
  }
  await attempt(tx, 'queue the receipt email', () =>
    queueEmails(tx, [
      {
        userId,
        type: 'PAYMENT_RECEIVED',
        dedupeKey: `PAYMENT:${payment.id}:PAYMENT_RECEIVED:${userId}`,
        invoiceId: payment.invoiceId,
        data: { paymentId: payment.id },
      },
    ]),
  );
}

// To the Owner. PROBLEM: Razorpay captured something other than what we asked for, so it isn't
// booked. LATE: it came too late for its invoice, so some or all of it became credit.
export type AttentionKind = 'PROBLEM' | 'LATE';

export async function queuePaymentNeedsAttention(
  tx: Prisma.TransactionClient,
  payment: { id: string; invoiceId: string },
  kind: AttentionKind,
): Promise<void> {
  await attempt(tx, 'queue the email about an online payment', async () => {
    const owner = await tx.user.findFirst({ where: { role: 'OWNER' }, select: { id: true } });
    if (owner !== null) {
      await queueEmails(tx, [
        {
          userId: owner.id,
          type: 'PAYMENT_NEEDS_ATTENTION',
          dedupeKey: `PAYMENT:${payment.id}:PAYMENT_NEEDS_ATTENTION:${kind}`,
          invoiceId: payment.invoiceId,
          data: { paymentId: payment.id, kind },
        },
      ]);
    }
  });
}

// ── Maintenance and announcements (group F) ──
// Not money, so no `attempt`: if the email can't be queued, the change is refused and tried again,
// and nobody waits for a Counter meanwhile.

// Every status change tells the other side: the Owner's the household, a tenant's the Owner. One
// that closed by itself tells nobody: the email that said "resolved" gave the date.
export async function queueMaintenanceUpdate(
  tx: Prisma.TransactionClient,
  eventId: string,
  leaseId: string | null,
  by: ActorType,
): Promise<void> {
  let userIds: string[] = [];
  if (by === 'TENANT') {
    const owners = await tx.user.findMany({ where: { role: 'OWNER' }, select: { id: true } });
    userIds = owners.map((owner) => owner.id);
  } else if (by === 'OWNER' && leaseId !== null) {
    userIds = await householdUserIds(tx, leaseId);
  }
  await queueEmails(
    tx,
    userIds.map((userId) => ({
      userId,
      type: 'MAINTENANCE_UPDATE',
      dedupeKey: `MAINTENANCE:${eventId}:${userId}`,
      data: { eventId },
    })),
  );
}

// Returns how many were queued. One per tenant and announcement, for ever: the key says so.
export async function queueAnnouncement(
  tx: Prisma.TransactionClient,
  announcementId: string,
  userIds: string[],
): Promise<number> {
  return queueEmails(
    tx,
    userIds.map((userId) => ({
      userId,
      type: 'ANNOUNCEMENT',
      dedupeKey: `ANNOUNCEMENT:${announcementId}:${userId}`,
      data: { announcementId },
    })),
  );
}
