import { z } from 'zod';
import type { NotificationLog, Prisma } from '../../../generated/prisma/client.js';
import type { ActorType, MaintenanceStatus } from '../../../generated/prisma/enums.js';
import { issueAccountToken } from '../../lib/accountTokens.js';
import { appUrl, tokenLink } from '../../lib/appLinks.js';
import { dayLabel, daysFrom, momentLabel, monthLabel, todayIn } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { lockAccount } from '../../lib/tenantLocks.js';
import { UNPAID_INVOICE_STATUSES } from '../invoices/invoices.rules.js';
import { closesAt } from '../maintenance/maintenance.rules.js';

// What each queued email says, written at the moment it's sent. The row holds only ids, so the
// text can't be out of date: a reminder shows what is owed now, and one that isn't true any more
// (the invoice was paid, the lease ended) is skipped, with the reason kept on the row.

export type WrittenEmail =
  { send: { to: string; subject: string; text: string } } | { skip: string };

type Row = Pick<NotificationLog, 'id' | 'type' | 'userId' | 'toEmail' | 'invoiceId' | 'data'>;

interface Context {
  to: string;
  name: string;
  businessName: string;
  today: Date; // the Owner's
  timezone: string;
  now: Date;
}

const paymentData = z.object({ paymentId: z.uuid(), kind: z.enum(['PROBLEM', 'LATE']).optional() });
const leaseData = z.object({ leaseId: z.uuid() });
const eventData = z.object({ eventId: z.uuid() });
const announcementData = z.object({ announcementId: z.uuid() });

function letter(name: string, paragraphs: (string | null)[], from: string): string {
  return [`Hello ${name},`, ...paragraphs.filter((p) => p !== null), from].join('\n\n');
}

const flatSelect = {
  select: {
    number: true,
    floor: { select: { building: { select: { name: true } } } },
  },
} satisfies Prisma.FlatDefaultArgs;

type FlatNames = Prisma.FlatGetPayload<typeof flatSelect>;

function home(flat: FlatNames): string {
  return `flat ${flat.number}, ${flat.floor.building.name}`;
}

// ── Invoices: the new-invoice email and every reminder ──

const invoiceSelect = {
  number: true,
  type: true,
  status: true,
  totalPaise: true,
  paidPaise: true,
  dueDate: true,
  periodStart: true,
  lease: { select: { flat: flatSelect } },
} satisfies Prisma.InvoiceSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;

function whatFor(invoice: Pick<InvoiceRow, 'type' | 'periodStart'>): string {
  switch (invoice.type) {
    case 'RENT':
      return invoice.periodStart === null ? 'Rent' : `Rent for ${monthLabel(invoice.periodStart)}`;
    case 'DEPOSIT':
      return 'Security deposit';
    case 'CHARGE':
      return 'Charges';
  }
}

// From the calendar, not from the type of reminder: one that had to wait a day (our allowance at
// the email provider was used up) must not say "due today" about yesterday.
function dueText(dueDate: Date, today: Date): string {
  const late = daysFrom(dueDate, today);
  if (late < 0) return `due on ${dayLabel(dueDate)}`;
  if (late === 0) return 'due today';
  return `${late} day${late === 1 ? '' : 's'} overdue`;
}

async function writeInvoiceEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  if (row.invoiceId === null) {
    throw new Error(`Email ${row.id} names no invoice`);
  }
  const invoice = await prisma.invoice.findUniqueOrThrow({
    where: { id: row.invoiceId },
    select: invoiceSelect,
  });
  const unpaid: readonly string[] = UNPAID_INVOICE_STATUSES;
  if (!unpaid.includes(invoice.status)) {
    return { skip: `Nothing is owed on ${invoice.number} any more (${invoice.status}).` };
  }
  const owed = invoice.totalPaise - invoice.paidPaise;
  const due = dueText(invoice.dueDate, ctx.today);
  const amount = formatRupees(owed);
  const heading = {
    INVOICE_ISSUED: `New invoice ${invoice.number}: ${amount}, ${due}`,
    PAYMENT_OVERDUE_7_FINAL: `Final reminder: ${amount} is ${due} (${invoice.number})`,
  };
  const subject =
    row.type === 'INVOICE_ISSUED' || row.type === 'PAYMENT_OVERDUE_7_FINAL'
      ? heading[row.type]
      : `Reminder: ${amount} is ${due} (${invoice.number})`;
  return {
    send: {
      to: ctx.to,
      subject,
      text: letter(
        ctx.name,
        [
          `${whatFor(invoice)}, ${home(invoice.lease.flat)}.`,
          [
            `Invoice: ${invoice.number}`,
            `Still to pay: ${amount}${invoice.paidPaise > 0 ? ` of ${formatRupees(invoice.totalPaise)}` : ''}`,
            `Due date: ${dayLabel(invoice.dueDate)}`,
          ].join('\n'),
          `See it at ${appUrl()}`,
          row.type === 'PAYMENT_OVERDUE_7_FINAL'
            ? 'This is the last automatic reminder. Please pay now, or talk to your landlord.'
            : null,
          row.type === 'INVOICE_ISSUED'
            ? null
            : 'If you paid in the last few hours, you can ignore this.',
        ],
        ctx.businessName,
      ),
    },
  };
}

// ── Payments ──

async function writeReceiptEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  const { paymentId } = paymentData.parse(row.data);
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      status: true,
      amountPaise: true,
      appliedPaise: true,
      receiptNumber: true,
      paidOn: true,
      invoice: { select: { number: true, type: true, periodStart: true } },
    },
  });
  if (payment.status !== 'SUCCEEDED') {
    return { skip: `The payment is ${payment.status} now.` };
  }
  const { invoice } = payment;
  const credit = payment.amountPaise - (payment.appliedPaise ?? payment.amountPaise);
  const amount = formatRupees(payment.amountPaise);
  return {
    send: {
      to: ctx.to,
      subject: `We received your payment of ${amount} (${payment.receiptNumber})`,
      text: letter(
        ctx.name,
        [
          `Thank you. We received ${amount}${payment.paidOn === null ? '' : ` on ${dayLabel(payment.paidOn)}`}.`,
          [
            `Receipt: ${payment.receiptNumber}`,
            `For: ${whatFor(invoice)} (invoice ${invoice.number})`,
            ...(credit > 0 ? [`Kept as credit on your lease: ${formatRupees(credit)}`] : []),
          ].join('\n'),
          `The receipt is at ${appUrl()}`,
        ],
        ctx.businessName,
      ),
    },
  };
}

async function writeAttentionEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  const { paymentId, kind } = paymentData.parse(row.data);
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      amountPaise: true,
      appliedPaise: true,
      captureProblem: true,
      captureResolvedAt: true,
      paidBy: { select: { user: { select: { name: true } } } },
      invoice: { select: { number: true, lease: { select: { flat: flatSelect } } } },
    },
  });
  const where = `invoice ${payment.invoice.number}, ${home(payment.invoice.lease.flat)}`;
  const who = payment.paidBy?.user.name ?? 'A tenant';
  if (kind === 'PROBLEM') {
    if (payment.captureResolvedAt !== null) {
      return { skip: 'The problem has been dealt with.' };
    }
    return {
      send: {
        to: ctx.to,
        subject: `An online payment needs you: ${payment.invoice.number}`,
        text: letter(
          ctx.name,
          [
            `${who} paid online for ${where}, but what Razorpay collected isn't what we asked for, so it hasn't been booked.`,
            payment.captureProblem,
            `Look at it in Razorpay, then refund it or mark it as dealt with: ${appUrl()}`,
          ],
          'RentFlo',
        ),
      },
    };
  }
  const credit = payment.amountPaise - (payment.appliedPaise ?? 0);
  return {
    send: {
      to: ctx.to,
      subject: `A late online payment became credit: ${payment.invoice.number}`,
      text: letter(
        ctx.name,
        [
          `${who}'s online payment of ${formatRupees(payment.amountPaise)} for ${where} arrived after the invoice could take all of it.`,
          `${formatRupees(credit)} was kept as credit on the lease. If the lease has ended, it may have to be refunded.`,
          `See it at ${appUrl()}`,
        ],
        'RentFlo',
      ),
    },
  };
}

// ── For the Owner, in the morning ──

const DIGEST_LINES = 50;

async function writeDigest(ctx: Context): Promise<WrittenEmail> {
  const where = {
    status: { in: [...UNPAID_INVOICE_STATUSES] },
    dueDate: { lt: ctx.today },
  } satisfies Prisma.InvoiceWhereInput;
  const [invoices, total] = await Promise.all([
    prisma.invoice.findMany({
      where,
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      take: DIGEST_LINES,
      select: {
        ...invoiceSelect,
        lease: {
          select: {
            flat: flatSelect,
            tenants: {
              where: { role: 'PRIMARY' },
              select: { tenant: { select: { user: { select: { name: true } } } } },
            },
          },
        },
      },
    }),
    prisma.invoice.aggregate({ where, _count: true, _sum: { totalPaise: true, paidPaise: true } }),
  ]);
  if (invoices.length === 0) {
    return { skip: 'Nothing is overdue any more.' };
  }
  const owed = (total._sum.totalPaise ?? 0) - (total._sum.paidPaise ?? 0);
  const lines = invoices.map((invoice) => {
    const name = invoice.lease.tenants[0]?.tenant.user.name ?? 'no primary tenant';
    const amount = formatRupees(invoice.totalPaise - invoice.paidPaise);
    return `${invoice.number}  ${amount}  ${dueText(invoice.dueDate, ctx.today)}  ${name}, ${home(invoice.lease.flat)}`;
  });
  if (total._count > lines.length) {
    lines.push(`and ${total._count - lines.length} more`);
  }
  const count = `${total._count} overdue invoice${total._count === 1 ? '' : 's'}`;
  return {
    send: {
      to: ctx.to,
      subject: `${count}, ${formatRupees(owed)} in all`,
      text: letter(
        ctx.name,
        [
          'The automatic reminders have ended for at least one of these. You can still send one by hand from the invoice page.',
          lines.join('\n'),
          `All overdue invoices: ${appUrl()}`,
        ],
        'RentFlo',
      ),
    },
  };
}

async function writeLeaseEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  const { leaseId } = leaseData.parse(row.data);
  const lease = await prisma.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: {
      status: true,
      endDate: true,
      moveOutDate: true,
      flat: flatSelect,
      tenants: { select: { tenant: { select: { user: { select: { name: true } } } } } },
    },
  });
  const place = home(lease.flat);
  const names = lease.tenants.map(({ tenant }) => tenant.user.name).join(', ');
  if (row.type === 'LEASE_EXPIRING') {
    if (lease.status !== 'ACTIVE') {
      return { skip: `The lease is ${lease.status} now.` };
    }
    return {
      send: {
        to: ctx.to,
        subject: `Lease ending on ${dayLabel(lease.endDate)}: ${place}`,
        text: letter(
          ctx.name,
          [
            `The lease of ${names} for ${place} ends on ${dayLabel(lease.endDate)}.`,
            'Renew it, or record their notice. If you do neither it carries on month by month, and rent is still billed.',
            appUrl(),
          ],
          'RentFlo',
        ),
      },
    };
  }
  if (lease.status !== 'NOTICE' || lease.moveOutDate === null) {
    return { skip: `The lease is ${lease.status} now.` };
  }
  return {
    send: {
      to: ctx.to,
      subject: `Move-out date passed: ${place}`,
      text: letter(
        ctx.name,
        [
          `${names} were due to leave ${place} on ${dayLabel(lease.moveOutDate)}, and the lease hasn't been ended.`,
          'End it once they have left, so the last rent and the deposit can be settled.',
          appUrl(),
        ],
        'RentFlo',
      ),
    },
  };
}

// ── Maintenance requests and announcements ──

async function writeMaintenanceEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  const { eventId } = eventData.parse(row.data);
  const { request, ...event } = await prisma.maintenanceEvent.findUniqueOrThrow({
    where: { id: eventId },
    select: {
      fromStatus: true,
      toStatus: true,
      note: true,
      actorType: true,
      createdAt: true,
      actor: { select: { name: true } },
      request: {
        select: {
          number: true,
          title: true,
          description: true,
          priority: true,
          vendorName: true,
          vendorPhone: true,
          scheduledFor: true,
          building: { select: { name: true } },
          flat: { select: { number: true } },
        },
      },
    },
  });
  const where =
    request.flat === null
      ? request.building.name
      : `flat ${request.flat.number}, ${request.building.name}`;
  // The event's own words: by the time this goes out, the request may have moved on.
  const [happened, details] = maintenanceNews(event, request, ctx);
  const urgent = event.fromStatus === null && request.priority === 'URGENT' ? 'Urgent: ' : '';
  return {
    send: {
      to: ctx.to,
      subject: `${urgent}Request #${request.number} ${happened}: ${request.title}`,
      text: letter(
        ctx.name,
        [`Request #${request.number}, "${request.title}", ${where}.`, ...details, appUrl()],
        event.actorType === 'OWNER' ? ctx.businessName : 'RentFlo',
      ),
    },
  };
}

interface MaintenanceNews {
  fromStatus: string | null;
  toStatus: MaintenanceStatus | null;
  note: string | null;
  createdAt: Date;
  actorType: ActorType;
  actor: { name: string } | null;
}

// What to call it in the subject, and the paragraphs that explain it.
function maintenanceNews(
  event: MaintenanceNews,
  request: {
    description: string;
    vendorName: string | null;
    vendorPhone: string | null;
    scheduledFor: Date | null;
  },
  ctx: Context,
): [string, (string | null)[]] {
  const who = event.actorType === 'TENANT' ? (event.actor?.name ?? 'A tenant') : 'Your landlord';
  switch (event.toStatus) {
    case 'OPEN':
      return event.fromStatus === null
        ? ['raised', [`${who} raised it:`, request.description]]
        : ['reopened', [`${who} says it isn't fixed:`, event.note]];
    case 'IN_PROGRESS': {
      const vendor = [request.vendorName, request.vendorPhone].filter((part) => part !== null);
      return [
        'in progress',
        [
          'Work on it has started.',
          vendor.length > 0 ? `Who is coming: ${vendor.join(', ')}` : null,
          request.scheduledFor === null
            ? null
            : `Planned for ${momentLabel(request.scheduledFor, ctx.timezone)}`,
        ],
      ];
    }
    case 'RESOLVED': {
      const last = dayLabel(todayIn(ctx.timezone, closesAt(event.createdAt)));
      return [
        'resolved',
        [
          event.note,
          `If it's fixed, please confirm it. If it isn't, reopen it before ${last}; after that it closes by itself.`,
        ],
      ];
    }
    case 'CLOSED':
      return ['closed', [`${who} confirmed that it's done.`]];
    case 'CANCELLED':
      return ['cancelled', [`${who} cancelled it.`, event.note]];
    case null:
      throw new Error('Comments are never emailed');
  }
}

async function writeAnnouncementEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  const { announcementId } = announcementData.parse(row.data);
  const { title, body, archivedAt, expiresAt } = await prisma.announcement.findUniqueOrThrow({
    where: { id: announcementId },
    select: { title: true, body: true, archivedAt: true, expiresAt: true },
  });
  if (archivedAt !== null) {
    return { skip: 'The announcement was archived.' };
  }
  if (expiresAt !== null && expiresAt <= ctx.now) {
    return { skip: 'The announcement has expired.' };
  }
  return {
    send: { to: ctx.to, subject: title, text: letter(ctx.name, [body], ctx.businessName) },
  };
}

// ── Accounts ──

// Makes the one-time link. In a transaction holding the account's locks, so an email change or
// a disabled login either happened before (and this sees it) or comes after (and ends this link).
async function writeTokenEmail(row: Row, ctx: Context): Promise<WrittenEmail> {
  type Issued = { skip: string } | { skip: null; to: string; rawToken: string };
  const issued = await prisma.$transaction(async (tx): Promise<Issued> => {
    await lockAccount(tx, row.userId);
    const { status } = await tx.notificationLog.findUniqueOrThrow({
      where: { id: row.id },
      select: { status: true },
    });
    const user = await tx.user.findUniqueOrThrow({
      where: { id: row.userId },
      select: { email: true, loginEnabled: true, passwordHash: true },
    });
    if (status !== 'QUEUED') {
      return { skip: 'Replaced by a later request.' };
    }
    if (!user.loginEnabled || user.passwordHash === null) {
      return { skip: "This account can't log in." };
    }
    if (row.type === 'PASSWORD_RESET') {
      const token = { type: 'PASSWORD_RESET', userId: row.userId } as const;
      return { skip: null, to: user.email, rawToken: await issueAccountToken(tx, token, ctx.now) };
    }
    if (row.toEmail === null) {
      throw new Error(`Email ${row.id} has no address to confirm`);
    }
    const token = { type: 'EMAIL_CHANGE', userId: row.userId, newEmail: row.toEmail } as const;
    return { skip: null, to: row.toEmail, rawToken: await issueAccountToken(tx, token, ctx.now) };
  });
  if (issued.skip !== null) {
    return { skip: issued.skip };
  }
  if (row.type === 'PASSWORD_RESET') {
    return {
      send: {
        to: issued.to,
        subject: 'Choose a new RentFlo password',
        text: letter(
          ctx.name,
          [
            'Somebody asked for a new password for your RentFlo account. If it was you, choose one here:',
            tokenLink('/reset-password', issued.rawToken),
            'The link works once, for one hour. Your old password works until you choose a new one.',
            "If it wasn't you, you don't have to do anything.",
          ],
          'RentFlo',
        ),
      },
    };
  }
  return {
    send: {
      to: issued.to,
      subject: 'Confirm your email address for RentFlo',
      text: letter(
        ctx.name,
        [
          `${ctx.businessName} asked for this address to become your RentFlo login. If that's right, confirm it here:`,
          tokenLink('/confirm-email', issued.rawToken),
          'The page will ask for your current RentFlo password. The link works once, for 24 hours; until you use it, you log in with your old address.',
          "If you don't know what this is about, please ignore it: nothing will change.",
        ],
        'RentFlo',
      ),
    },
  };
}

// To the old address, which may have been a stranger's all along. So: no new address, no names.
function writeEmailChanged(ctx: Context): WrittenEmail {
  return {
    send: {
      to: ctx.to,
      subject: 'This address is no longer used for RentFlo',
      text: [
        'Hello,',
        'The email address of a RentFlo account was changed, and this address no longer belongs to it. Emails about the account go to the new address from now on.',
        "If this was your account and you didn't expect this, contact your landlord.",
        'RentFlo',
      ].join('\n\n'),
    },
  };
}

export async function writeEmail(row: Row, now: Date): Promise<WrittenEmail> {
  const [user, settings] = await Promise.all([
    prisma.user.findUniqueOrThrow({
      where: { id: row.userId },
      select: { email: true, name: true },
    }),
    prisma.appSettings.findUnique({
      where: { id: 1 },
      select: { businessName: true, timezone: true },
    }),
  ]);
  const timezone = settings?.timezone ?? 'Asia/Kolkata';
  const ctx: Context = {
    to: row.toEmail ?? user.email,
    name: user.name,
    businessName: settings?.businessName ?? 'RentFlo',
    today: todayIn(timezone, now),
    timezone,
    now,
  };
  switch (row.type) {
    case 'INVOICE_ISSUED':
    case 'PAYMENT_DUE_TODAY':
    case 'PAYMENT_OVERDUE_3':
    case 'PAYMENT_OVERDUE_7_FINAL':
    case 'PAYMENT_REMINDER_MANUAL':
      return writeInvoiceEmail(row, ctx);
    case 'PAYMENT_RECEIVED':
      return writeReceiptEmail(row, ctx);
    case 'PAYMENT_NEEDS_ATTENTION':
      return writeAttentionEmail(row, ctx);
    case 'OWNER_OVERDUE_DIGEST':
      return writeDigest(ctx);
    case 'LEASE_EXPIRING':
    case 'MOVE_OUT_PASSED':
      return writeLeaseEmail(row, ctx);
    case 'PASSWORD_RESET':
    case 'EMAIL_CHANGE_CONFIRM':
      return writeTokenEmail(row, ctx);
    case 'EMAIL_CHANGED':
      return writeEmailChanged(ctx);
    case 'MAINTENANCE_UPDATE':
      return writeMaintenanceEmail(row, ctx);
    case 'ANNOUNCEMENT':
      return writeAnnouncementEmail(row, ctx);
    // Sent while the Owner waits (tenantInvites.ts), so never queued.
    case 'TENANT_INVITE':
      throw new Error(`${row.type} emails are never queued`);
    default: {
      const unhandled: never = row.type;
      throw new Error(`Unhandled email type ${String(unhandled)}`);
    }
  }
}
