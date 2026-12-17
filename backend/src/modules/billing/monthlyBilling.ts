import type { Prisma } from '../../../generated/prisma/client.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import {
  addDays,
  firstDayOfMonth,
  lastDayOfMonth,
  toMonthString,
  todayIn,
} from '../../lib/dates.js';
import { isLiveStatus, LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { ensureRentInvoice, type EnsureRentResult } from '../invoices/invoices.rent.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';

// The monthly billing job (piece 23, ARCHITECTURE §4.2 and §4.5): on
// or after the Owner's generation day, the current month's RENT invoice for every ACTIVE or
// NOTICE lease. A plain function: the BullMQ worker (src/worker.ts) only calls it, and the
// tests call it directly with a fixed `now`.
//
// Imports only lock, invoice and date modules, never the leases or tenants services: those
// load the API's Redis client, which the worker doesn't use.

const SYSTEM: Actor = { actorType: 'SYSTEM', actorUserId: null, ip: null };

// What happened to each lease. EnsureRentResult['outcome'] is an indexed access on a union:
// the type of `outcome` across all its members, 'CREATED' | 'EXISTS' | 'NOT_BILLABLE'. The
// Record below needs a key for each, so a new outcome won't compile until it's counted.
type Outcome = EnsureRentResult['outcome'];

const COUNT_KEY: Record<Outcome, 'created' | 'exists' | 'notBillable'> = {
  CREATED: 'created',
  EXISTS: 'exists',
  NOT_BILLABLE: 'notBillable',
};

export interface BillingCounts {
  created: number;
  exists: number; // billed by someone else in the meantime (activation, generate, another run)
  notBillable: number; // no billable day after all (in practice a rent that rounds to ₹0)
  skipped: number; // no longer ACTIVE or NOTICE once locked
  failed: number; // threw; rolled back on its own; the next run tries again
}

export type BillingRun =
  | { ran: false; reason: 'BEFORE_GENERATION_DAY'; month: string; generationDay: number }
  | ({
      ran: true;
      month: string;
      // Read only: live leases that started before this month and have no RENT invoice for
      // the previous one (missed runs across a month boundary). The job never bills them;
      // the Owner generates them from the lease page.
      previousMonthUnbilled: number;
    } & BillingCounts);

// "This lease has a RENT invoice for the month starting `monthStart`", in any status (a VOID
// one waived the month, D10). The same range ensureRentInvoice looks up under the lock.
function rentInvoiceIn(monthStart: Date): Prisma.InvoiceWhereInput {
  return { type: 'RENT', periodStart: { gte: monthStart, lte: lastDayOfMonth(monthStart) } };
}

// Live leases with at least one day to bill in the month starting `monthStart`.
function billableIn(monthStart: Date): Prisma.LeaseWhereInput {
  return {
    status: { in: [...LIVE_LEASE_STATUSES] },
    startDate: { lte: lastDayOfMonth(monthStart) },
    OR: [{ moveOutDate: null }, { moveOutDate: { gte: monthStart } }],
  };
}

// One lease, in its own transaction, under its Lease lock (§1, money rows).
async function billLease(
  leaseId: string,
  month: Date,
  issueDate: Date,
  settings: Awaited<ReturnType<typeof readBillingSettings>>,
): Promise<Outcome | 'SKIPPED'> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockLeaseForUpdate(tx, leaseId);
    // Ended (piece 26) or gone since the candidate list was read.
    if (!locked || !isLiveStatus(locked.status)) {
      return 'SKIPPED';
    }
    const lease = await tx.lease.findUniqueOrThrow({
      where: { id: leaseId },
      select: { id: true, startDate: true, moveOutDate: true, monthlyRentPaise: true },
    });
    const result = await ensureRentInvoice(tx, lease, month, {
      issueDate,
      settings,
      actor: SYSTEM,
    });
    return result.outcome;
  });
}

export async function runMonthlyBilling(now: Date): Promise<BillingRun> {
  const started = Date.now();
  // 1. The month, decided once per run in the Owner's zone. A run that crosses midnight
  //    still bills the month it started in; the next hourly run sees the new day.
  const settings = await readBillingSettings(prisma);
  const today = todayIn(settings.timezone, now);
  const month = firstDayOfMonth(today);
  const monthString = toMonthString(month);
  if (today.getUTCDate() < settings.invoiceGenerationDay) {
    return {
      ran: false,
      reason: 'BEFORE_GENERATION_DAY',
      month: monthString,
      generationDay: settings.invoiceGenerationDay,
    };
  }

  // 2. Candidates: live leases with a day to bill this month and no invoice for it yet. The
  //    last filter only saves work (every run after the first finds nothing); the real
  //    "already billed?" check is ensureRentInvoice's read under the lock.
  const candidates = await prisma.lease.findMany({
    where: { ...billableIn(month), invoices: { none: rentInvoiceIn(month) } },
    select: { id: true },
    orderBy: { id: 'asc' },
  });

  // 3. One lease at a time, each in its own transaction: a failure rolls back that lease
  //    only, and the others carry on.
  const counts: BillingCounts = { created: 0, exists: 0, notBillable: 0, skipped: 0, failed: 0 };
  for (const { id } of candidates) {
    try {
      const outcome = await billLease(id, month, today, settings);
      if (outcome === 'SKIPPED') {
        counts.skipped += 1;
      } else {
        counts[COUNT_KEY[outcome]] += 1;
      }
    } catch (err) {
      counts.failed += 1;
      // The lease id only: no names, emails or amounts in logs.
      console.error('Monthly billing: lease failed', {
        leaseId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. Read only: last month's gaps, for the log (missed whole months are left to generate).
  const previousMonth = firstDayOfMonth(addDays(month, -1));
  const previousMonthUnbilled = await prisma.lease.count({
    where: { ...billableIn(previousMonth), invoices: { none: rentInvoiceIn(previousMonth) } },
  });

  const run: BillingRun = { ran: true, month: monthString, previousMonthUnbilled, ...counts };
  console.log('Monthly billing', { ...run, ms: Date.now() - started });
  return run;
}
