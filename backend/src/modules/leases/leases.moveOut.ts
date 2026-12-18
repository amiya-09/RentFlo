import type { Lease } from '../../../generated/prisma/client.js';
import type { InvoiceStatus } from '../../../generated/prisma/enums.js';
import {
  addDays,
  addMonths,
  daysFrom,
  daysInMonth,
  firstDayOfMonth,
  monthLabel,
  shortDayLabel,
  toDateOnly,
  toMonthString,
} from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import type { Warning } from '../../lib/warnings.js';
import { rentForMonth } from '../invoices/invoices.rent.js';

// What ending a lease does to its rent (piece 26b, ARCHITECTURE §5 "Ending a lease"): pure,
// so the preview can show it and endLease can carry it out, and both always agree.
//
// Every RENT invoice is brought to the days really lived, without ever editing one:
//   target = rentForMonth(the lease with its actual last day, that month), or ₹0 after it.
// Billed more than that → a credit note; billed less → an extra charge; not billed → an
// invoice. Amounts are differences between two results of rentForMonth, so nothing is rounded
// a second time: in the end the tenant pays exactly what a prorated invoice would have said.

// A RENT invoice as it stands: what was billed, for which days, and what was credited since.
export interface BilledRent {
  id: string;
  number: string;
  status: InvoiceStatus;
  periodStart: Date;
  periodEnd: Date;
  totalPaise: number;
  creditedPaise: number;
}

export interface MoveOutInput {
  lease: Pick<Lease, 'startDate' | 'monthlyRentPaise'>;
  noticedLastDay: Date | null; // the notice's date, when the lease is under notice
  // The actual last day, already checked: startDate ≤ lastDay ≤ today, or exactly the day
  // before the start for tenants who backed out (piece 28d), when every month is credited.
  lastDay: Date;
  rentInvoices: readonly BilledRent[];
}

export interface PlannedCredit {
  invoiceId: string;
  number: string;
  month: Date; // the month's 1st
  amountPaise: number;
  alreadyCreditedPaise: number;
  reason: string; // on the credit note, where the tenant reads it
}

// RENT: the month was never billed. EXTRA_DAYS: it was billed to the noticed day and the
// tenant stayed longer; a CHARGE, because a month has one RENT invoice and an issued invoice
// never changes.
export interface PlannedInvoice {
  kind: 'RENT' | 'EXTRA_DAYS';
  month: Date;
  description: string;
  amountPaise: number;
}

// Two lists rather than one list of steps, because their order matters: every credit note is
// issued before any invoice (the Counter's key order, ARCHITECTURE §1).
export interface MoveOutPlan {
  credits: PlannedCredit[];
  invoices: PlannedInvoice[];
  warnings: Warning[];
}

function daysBetween(from: Date, to: Date): number {
  return daysFrom(from, to) + 1; // both ends included (SPEC rule 2)
}

// "Rent for 11 to 15 Dec 2026 (5 of 31 days)", "Rent for 11 Dec 2026 (1 of 31 days)"
function extraDaysLabel(from: Date, to: Date): string {
  const days = daysBetween(from, to);
  const start = days === 1 ? '' : `${from.getUTCDate()} to `;
  return `Rent for ${start}${shortDayLabel(to)} ${to.getUTCFullYear()} (${days} of ${daysInMonth(to)} days)`;
}

// What a month should have been billed, with the lease ending on `lastDay` (null: not ending).
function targetFor(
  lease: MoveOutInput['lease'],
  lastDay: Date | null,
  month: Date,
): { totalPaise: number; days: number; lastBilledDay: Date | null } {
  const rent = rentForMonth({ ...lease, moveOutDate: lastDay }, month);
  return rent.billable
    ? { totalPaise: rent.totalPaise, days: rent.period.daysBilled, lastBilledDay: rent.period.end }
    : { totalPaise: 0, days: 0, lastBilledDay: null };
}

export interface Shortfall {
  amountPaise: number;
  description: string;
}

// The days of its month an invoice didn't bill, when the lease runs to `lastDay` (null: past
// the month). Earlier credit notes don't count: a goodwill credit must not be charged back.
// A VOID invoice waived its month (D10), so it's never short.
export function shortfallOf(
  lease: MoveOutInput['lease'],
  lastDay: Date | null,
  invoice: BilledRent,
): Shortfall | null {
  if (invoice.status === 'VOID') {
    return null;
  }
  const target = targetFor(lease, lastDay, firstDayOfMonth(invoice.periodStart));
  const amountPaise = target.totalPaise - invoice.totalPaise;
  if (amountPaise <= 0 || target.lastBilledDay === null) {
    return null;
  }
  return {
    amountPaise,
    description: extraDaysLabel(addDays(invoice.periodEnd, 1), target.lastBilledDay),
  };
}

// The Owner is told, not billed for: the app can't know whether they already raised a charge.
export function billedShortWarning(invoice: BilledRent, short: Shortfall): Warning {
  return {
    code: 'MONTH_BILLED_SHORT',
    message: `${invoice.number} billed ${monthLabel(invoice.periodStart)} only to ${shortDayLabel(invoice.periodEnd)}. Not billed: ${short.description}, ${formatRupees(short.amountPaise)}. If you haven't charged for these days yet, raise a charge.`,
  };
}

function creditFor(input: MoveOutInput, invoice: BilledRent): PlannedCredit | null {
  const month = firstDayOfMonth(invoice.periodStart);
  const target = targetFor(input.lease, input.lastDay, month);
  // Earlier credit notes count here: if the Owner already credited the unused days by hand,
  // crediting them again would give money away.
  const amountPaise = invoice.totalPaise - invoice.creditedPaise - target.totalPaise;
  if (invoice.status === 'VOID' || amountPaise <= 0) {
    return null;
  }
  const unusedDays = daysBetween(invoice.periodStart, invoice.periodEnd) - target.days;
  const less =
    invoice.creditedPaise === 0
      ? ''
      : `, less ${formatRupees(invoice.creditedPaise)} already credited`;
  const why =
    input.lastDay < input.lease.startDate
      ? `Backed out before moving in on ${toDateOnly(input.lease.startDate)}`
      : `Unused days after move-out on ${toDateOnly(input.lastDay)}`;
  return {
    invoiceId: invoice.id,
    number: invoice.number,
    month,
    amountPaise,
    alreadyCreditedPaise: invoice.creditedPaise,
    reason: `${why} (${unusedDays} of ${daysInMonth(month)} days)${less}`,
  };
}

// "November 2026", "September 2026 and November 2026", "July 2026, August 2026 and 3 more"
const MONTHS_NAMED = 3;
function listMonths(months: Date[]): string {
  const names = months.slice(0, MONTHS_NAMED).map(monthLabel);
  const more = months.length - names.length;
  const parts = more > 0 ? [...names, `${more} more`] : names;
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts.join('');
}

export function planMoveOut(input: MoveOutInput): MoveOutPlan {
  const { lease, noticedLastDay, lastDay } = input;
  const billed = [...input.rentInvoices].sort(
    (a, b) => a.periodStart.getTime() - b.periodStart.getTime(),
  );
  const plan: MoveOutPlan = { credits: [], invoices: [], warnings: [] };

  if (noticedLastDay !== null && noticedLastDay.getTime() !== lastDay.getTime()) {
    plan.warnings.push({
      code: 'MOVE_OUT_DIFFERS_FROM_NOTICE',
      message: `Notice was for ${toDateOnly(noticedLastDay)}; the last day is ${toDateOnly(lastDay)}. Rent is settled to the last day.`,
    });
  }

  for (const invoice of billed) {
    const credit = creditFor(input, invoice);
    if (credit !== null) {
      plan.credits.push(credit);
    }
    const short = shortfallOf(lease, lastDay, invoice);
    if (short === null) {
      continue;
    }
    // Billed to this notice's day, and they stayed past it: charged now. Short for any other
    // reason means an earlier notice was withdrawn, when the Owner was told to raise a charge
    // (withdrawNotice), so charging here could bill the same days twice.
    if (invoice.periodEnd.getTime() === noticedLastDay?.getTime()) {
      plan.invoices.push({
        kind: 'EXTRA_DAYS',
        month: firstDayOfMonth(invoice.periodStart),
        ...short,
      });
    } else {
      plan.warnings.push(billedShortWarning(invoice, short));
    }
  }

  // Months with no invoice. The job stops billing at the noticed day, so for a tenant who
  // stayed past it every month from there on is due now. Older gaps are only named: the Owner
  // may have settled them outside the app (a backdated lease), and generate still works.
  const stayedOn = noticedLastDay !== null && noticedLastDay < lastDay;
  const billFrom = firstDayOfMonth(stayedOn ? noticedLastDay : lastDay);
  const billedMonths = new Set(billed.map((invoice) => toMonthString(invoice.periodStart)));
  const unbilled: Date[] = [];
  for (
    let month = firstDayOfMonth(lease.startDate);
    month <= lastDay;
    month = addMonths(month, 1)
  ) {
    if (billedMonths.has(toMonthString(month))) {
      continue;
    }
    const target = targetFor(lease, lastDay, month);
    if (target.totalPaise === 0) {
      continue; // a rent so small that these days round to ₹0
    }
    if (month < billFrom) {
      unbilled.push(month);
    } else {
      plan.invoices.push({
        kind: 'RENT',
        month,
        description: `Rent — ${monthLabel(month)} (${target.days} of ${daysInMonth(month)} days)`,
        amountPaise: target.totalPaise,
      });
    }
  }
  if (unbilled.length > 0) {
    plan.warnings.push({
      code: 'UNBILLED_MONTHS',
      message: `No rent was billed for ${listMonths(unbilled)}. If it's still owed, generate ${unbilled.length === 1 ? 'it' : 'them'} from the lease page.`,
    });
  }
  plan.invoices.sort((a, b) => a.month.getTime() - b.month.getTime());
  return plan;
}
