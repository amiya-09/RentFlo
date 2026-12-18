import type { Prisma } from '../../../generated/prisma/client.js';
import type { Lease } from '../../../generated/prisma/client.js';
import type { BillingSettings } from '../../lib/billingSettings.js';
import {
  daysFrom,
  daysInMonth,
  firstDayOfMonth,
  lastDayOfMonth,
  monthLabel,
  shortDayLabel,
} from '../../lib/dates.js';
import { issueInvoice, type Actor, type RentPeriod } from './invoices.issue.js';
import type { NewInvoiceLine } from './invoices.rules.js';

// Rent for one calendar month (SPEC rules 1-2, ARCHITECTURE §4.1), piece 21. rentForMonth
// is the maths, pure; ensureRentInvoice is the idempotent step that the Owner's
// "generate" (piece 21), activation (22) and the monthly job (23) all call.

// ── The maths ──

// Pick<Lease, ...>: only the fields billing reads. endDate is left out on purpose: a lease
// past its agreed end is a holdover and is still billed every month (§3.1), so passing
// endDate where the last billed day goes (`moveOutDate ?? endDate`) can't even be written.
export type RentInput = Pick<Lease, 'startDate' | 'moveOutDate' | 'monthlyRentPaise'>;

// Why a month has nothing to bill: the lease starts after it, the tenants moved out before
// it (or backed out before moving in), or the few days billed round to ₹0 (a rent under 16
// paise; an edge, not a real case).
export type NotBillableReason = 'BEFORE_START' | 'AFTER_MOVE_OUT' | 'NOTHING_DUE';

export type RentForMonth =
  | { billable: true; period: RentPeriod; lines: NewInvoiceLine[]; totalPaise: number }
  | { billable: false; reason: NotBillableReason };

// round(numerator ÷ denominator), half up, in whole numbers only. Both are positive integers
// below 2^53 (rent ≤ 2,147,483,647, times at most 31 days ≈ 6.7e10), so `%` is exact, and
// Math.floor of the quotient is too: a quotient that isn't a whole number is at least
// 1/denominator (≥ 1/31) away from one, far more than a double's rounding error at this
// size. Half up: a half paisa rounds up, as Math.round does for positive numbers, but here
// the tie is decided by comparing integers, never by a float landing on .5.
export function roundHalfUp(numerator: number, denominator: number): number {
  const whole = Math.floor(numerator / denominator);
  const remainder = numerator % denominator;
  return 2 * remainder >= denominator ? whole + 1 : whole;
}

// The rent for the month starting `monthStart` (the 1st, at UTC midnight).
// Billed days: from the later of the 1st and the move-in day, to the earlier of the month's
// last day and the move-out day, both inclusive (SPEC rule 2).
export function rentForMonth(lease: RentInput, monthStart: Date): RentForMonth {
  if (firstDayOfMonth(monthStart).getTime() !== monthStart.getTime()) {
    throw new Error(`A month starts on the 1st at UTC midnight, not ${monthStart.toISOString()}`);
  }
  const monthEnd = lastDayOfMonth(monthStart);
  if (lease.startDate > monthEnd) {
    return { billable: false, reason: 'BEFORE_START' };
  }
  if (lease.moveOutDate !== null && lease.moveOutDate < monthStart) {
    return { billable: false, reason: 'AFTER_MOVE_OUT' };
  }
  // Backed out (piece 28d): the last day is the day before the start, so no day was lived.
  // Said here rather than left to the arithmetic below, which would count from the start to
  // the day before it (0 days) and call it NOTHING_DUE, a reason that means "a tiny rent".
  if (lease.moveOutDate !== null && lease.moveOutDate < lease.startDate) {
    return { billable: false, reason: 'AFTER_MOVE_OUT' };
  }

  const movedIn = lease.startDate > monthStart;
  const movingOut = lease.moveOutDate !== null && lease.moveOutDate < monthEnd;
  const start = movedIn ? lease.startDate : monthStart;
  const end = movingOut && lease.moveOutDate !== null ? lease.moveOutDate : monthEnd;
  const daysBilled = daysFrom(start, end) + 1;
  const monthDays = daysInMonth(monthStart);
  const rent = lease.monthlyRentPaise;
  const prorated = roundHalfUp(rent * daysBilled, monthDays);
  if (prorated === 0) {
    return { billable: false, reason: 'NOTHING_DUE' };
  }

  // §2.8: the full rent, then the days not occupied as a visible deduction, so the tenant
  // can check it. A full month (and a tiny rent that rounds back up to itself) is one line.
  const lines: NewInvoiceLine[] = [
    { kind: 'RENT', description: `Rent — ${monthLabel(monthStart)}`, amountPaise: rent },
  ];
  if (prorated < rent) {
    const inDay = shortDayLabel(start);
    const outDay = shortDayLabel(end);
    const when =
      movedIn && movingOut
        ? `Move-in ${inDay}, move-out ${outDay}`
        : movedIn
          ? `Move-in ${inDay}`
          : `Move-out ${outDay}`;
    lines.push({
      kind: 'PRORATION_ADJUSTMENT',
      // "Move-in 12 Dec", "Move-out 10 Dec", "Move-in 12 Dec, move-out 20 Dec"
      description: `${when}: ${daysBilled} of ${monthDays} days billed`,
      amountPaise: prorated - rent,
    });
  }
  return {
    billable: true,
    period: { start, end, daysBilled, daysInMonth: monthDays },
    lines,
    totalPaise: prorated,
  };
}

// ── The idempotent step ──

export type EnsureRentResult =
  | { outcome: 'CREATED'; invoiceId: string }
  | { outcome: 'EXISTS'; invoiceId: string } // any status: VOID means the month was waived
  | { outcome: 'NOT_BILLABLE'; reason: NotBillableReason };

export interface RentContext {
  issueDate: Date; // the Owner's today
  settings: BillingSettings;
  actor: Actor;
}

// The lease row as read after its lock.
export type RentLease = RentInput & { id: string };

// The month's RENT invoice: the one already issued, or a new one, or the reason there's none.
//
// PRECONDITION: the caller holds the Lease FOR UPDATE (ARCHITECTURE §1, money rows) and has
// read the settings and today after its locks. That lock is what makes this safe to call
// twice at once: the second caller waits, then finds the first's invoice. The unique index
// (leaseId, type, periodStart) is only the backstop; its P2002 isn't mapped, because with
// the lock it can't happen, and a 500 would expose a caller that forgot the lock.
export async function ensureRentInvoice(
  tx: Prisma.TransactionClient,
  lease: RentLease,
  monthStart: Date,
  ctx: RentContext,
): Promise<EnsureRentResult> {
  // By the month's range, not the periodStart computed now: if the lease's dates make this
  // month compute differently later (a notice after the month was billed in full), the
  // invoice already issued still counts. The difference is settled by a credit note at
  // move-out (piece 26), never by a second invoice. Any status: a VOID one waived the month.
  const existing = await tx.invoice.findFirst({
    where: {
      leaseId: lease.id,
      type: 'RENT',
      periodStart: { gte: monthStart, lte: lastDayOfMonth(monthStart) },
    },
    select: { id: true },
  });
  if (existing) {
    return { outcome: 'EXISTS', invoiceId: existing.id };
  }

  const rent = rentForMonth(lease, monthStart);
  if (!rent.billable) {
    return { outcome: 'NOT_BILLABLE', reason: rent.reason };
  }
  const invoice = await issueInvoice(tx, {
    type: 'RENT',
    leaseId: lease.id,
    lines: rent.lines,
    period: rent.period,
    issueDate: ctx.issueDate,
    settings: ctx.settings,
    actor: ctx.actor,
  });
  return { outcome: 'CREATED', invoiceId: invoice.id };
}
