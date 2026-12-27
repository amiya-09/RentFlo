import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuditEntry } from '../../lib/audit.js';
import { recordAudit } from '../../lib/audit.js';
import type { BillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { toDateOnly } from '../../lib/dates.js';
import { applyLeaseCredit } from '../credit/credit.apply.js';
import { lockLeaseRecipients, queueInvoiceIssued } from '../notifications/notifications.queue.js';
import {
  checkLines,
  computeInvoiceStatus,
  invoiceDueDate,
  type NewInvoiceLine,
} from './invoices.rules.js';

// The one way an invoice comes into existence (ARCHITECTURE §3.2): the Owner's CHARGE
// (piece 20), RENT (21), activation's DEPOSIT and first RENT (22), the monthly job (23) and
// renewal top-ups (28) all call this. Credit waiting on the lease pays it at once (piece 24).
//
// PRECONDITION: the caller holds the Lease FOR UPDATE (ARCHITECTURE §1, money rows) and has
// read the billing settings and "today" after its locks. The rule-4 race tests check the
// CHARGE path does.

// Who issued it, for the audit row: the Owner, or SYSTEM for the job (piece 23).
export type Actor = Pick<AuditEntry, 'actorType' | 'actorUserId' | 'ip'>;

// Nobody in particular: the billing job, or Razorpay telling us about a payment.
export const SYSTEM: Actor = { actorType: 'SYSTEM', actorUserId: null, ip: null };

// RENT only: the days billed and the proration inputs, stored so the maths can be re-checked.
export interface RentPeriod {
  start: Date;
  end: Date;
  daysBilled: number;
  daysInMonth: number;
}

interface IssueCommon {
  leaseId: string;
  lines: NewInvoiceLine[];
  issueDate: Date; // the Owner's today
  settings: BillingSettings;
  actor: Actor;
}

// A discriminated union on `type`: a RENT invoice must come with its period, and no other
// type can have one (`period?: never` means the key may only be absent). So "a deposit with
// a billing period" or "rent without one" fails to compile instead of reaching the database.
export type IssueInvoiceInput =
  | (IssueCommon & { type: 'RENT'; period: RentPeriod; requestId?: never })
  | (IssueCommon & { type: 'DEPOSIT'; period?: never; requestId?: never })
  // The form's id, when it sent one (CHECK Invoice_request_id: CHARGE only).
  | (IssueCommon & { type: 'CHARGE'; period?: never; requestId?: string | undefined });

export async function issueInvoice(
  tx: Prisma.TransactionClient,
  input: IssueInvoiceInput,
): Promise<{ id: string; number: string }> {
  const totalPaise = checkLines(input.type, input.lines);
  const dueDate = invoiceDueDate(input.type, input.issueDate, input.settings, input.period?.start);
  const status = computeInvoiceStatus(totalPaise, 0, null); // ISSUED
  // Who gets the email about it, locked before the Counter (notifications.queue.ts, rule 2).
  const recipients = await lockLeaseRecipients(tx, input.leaseId);
  // The year of the Owner's issue date: issueDate is UTC midnight of their calendar day, so
  // its UTC year is that day's year (1 Jan 00:30 in India is numbered in the new year).
  // The LAST lock (counter.ts): everything after it touches only rows of the lease the
  // caller holds, so this never waits while the whole system queues on the Counter (R-ctr).
  const number = await allocateNumber(tx, 'INVOICE', input.issueDate.getUTCFullYear());

  const period = input.period ?? null;
  const invoice = await tx.invoice.create({
    data: {
      number,
      leaseId: input.leaseId,
      type: input.type,
      status,
      requestId: input.requestId ?? null,
      totalPaise,
      issueDate: input.issueDate,
      dueDate,
      periodStart: period?.start ?? null,
      periodEnd: period?.end ?? null,
      daysBilled: period?.daysBilled ?? null,
      daysInMonth: period?.daysInMonth ?? null,
      lines: {
        create: input.lines.map((line, index) => ({
          kind: line.kind,
          description: line.description,
          amountPaise: line.amountPaise,
          sortOrder: index,
        })),
      },
    },
    select: { id: true, number: true },
  });

  // Credit waiting on the lease goes to its oldest unpaid invoice, usually this new one.
  const credit = await applyLeaseCredit(tx, input.leaseId, { today: input.issueDate });

  await recordAudit(tx, {
    ...input.actor,
    action: 'INVOICE_ISSUED',
    entityType: 'INVOICE',
    entityId: invoice.id,
    after: {
      number,
      leaseId: input.leaseId,
      type: input.type,
      totalPaise,
      issueDate: toDateOnly(input.issueDate),
      dueDate: toDateOnly(dueDate),
      period:
        period === null
          ? null
          : {
              start: toDateOnly(period.start),
              end: toDateOnly(period.end),
              daysBilled: period.daysBilled,
              daysInMonth: period.daysInMonth,
            },
      lines: input.lines.map((line) => ({
        kind: line.kind,
        description: line.description,
        amountPaise: line.amountPaise,
      })),
      // The credit ledger rows this issue caused (SPEC rule 8).
      creditApplied: credit.applied,
      creditSweep: credit.sweep,
    },
  });
  await queueInvoiceIssued(tx, invoice.id, recipients, input.settings.timezone);
  return invoice;
}
