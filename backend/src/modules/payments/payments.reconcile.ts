import type { Prisma } from '../../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { SYSTEM } from '../invoices/invoices.issue.js';
import { syncOrder, type SyncOutcome } from './payments.sync.js';

// The two payment jobs (piece 34b, ARCHITECTURE §4.2). Plain functions, as runMonthlyBilling:
// the BullMQ worker (src/worker.ts) only calls them, and the tests call them with a fixed `now`.
// Safe to run twice, or at the same time as a webhook or the Owner's check: syncOrder is.

// A webhook normally comes within seconds, so before this there's no point in asking.
const ASK_AFTER_MINUTES = 10;
// A tenant who closed the window shouldn't hold the invoice for longer.
const RELEASE_AFTER_MINUTES = 30;
// Razorpay collects an approved payment within 5 days (CAPTURE_WITHIN_MINUTES, lib/razorpay.ts).
const RECHECK_DAYS = 7;

const MINUTE = 60_000;

const COUNT_KEY = {
  APPLIED: 'applied',
  MISMATCH: 'mismatched',
  RELEASED: 'released',
  UNCHANGED: 'unchanged',
} as const satisfies Record<SyncOutcome, string>;

export interface ReconcileRun {
  checked: number;
  applied: number;
  mismatched: number; // the daily re-check counts one again for as long as it looks at it
  released: number;
  unchanged: number;
  failed: number; // threw; the next run tries again
}

async function syncAll(
  job: string,
  where: Prisma.PaymentWhereInput,
  now: Date,
): Promise<ReconcileRun> {
  const payments = await prisma.payment.findMany({
    where: { method: 'RAZORPAY', ...where },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  const run: ReconcileRun = {
    checked: payments.length,
    applied: 0,
    mismatched: 0,
    released: 0,
    unchanged: 0,
    failed: 0,
  };
  // One at a time, each on its own: one that throws doesn't stop the others.
  for (const { id } of payments) {
    try {
      const outcome = await syncOrder(id, {
        now,
        releaseAfterMinutes: RELEASE_AFTER_MINUTES,
        actor: SYSTEM,
      });
      run[COUNT_KEY[outcome]] += 1;
    } catch (err) {
      run.failed += 1;
      // The payment id only: no names or amounts in logs.
      console.error(`${job}: payment failed`, {
        paymentId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (run.checked > 0) {
    console.log(job, run);
  }
  return run;
}

// Every 15 minutes: payments still waiting. Applies what was captured and gives up on the rest
// in time.
export async function reconcilePending(now: Date): Promise<ReconcileRun> {
  const before = new Date(now.getTime() - ASK_AFTER_MINUTES * MINUTE);
  return syncAll('Payment poll', { status: 'PENDING', createdAt: { lt: before } }, now);
}

// Once a day: payments we gave up on, in case the money came after all and the webhook that
// said so was lost. Nothing else would ever find it. Flagged ones aren't left out: never
// applying those is applyCapturedPayment's rule, not a filter's here.
export async function recheckFailed(now: Date): Promise<ReconcileRun> {
  const since = new Date(now.getTime() - RECHECK_DAYS * 24 * 60 * MINUTE);
  return syncAll('Failed payment re-check', { status: 'FAILED', createdAt: { gte: since } }, now);
}
