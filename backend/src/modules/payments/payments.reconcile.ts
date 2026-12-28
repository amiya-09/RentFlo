import type { Prisma } from '../../../generated/prisma/client.js';
import { GatewayBusyError, GatewayError, GatewayPausedError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { errorMessage } from '../../lib/safeError.js';
import { SYSTEM } from '../invoices/invoices.issue.js';
import { CHECKOUT_MINUTES } from './payments.rules.js';
import { syncOrder, type SyncOutcome } from './payments.sync.js';

// The two payment jobs (piece 34b, ARCHITECTURE §4.2). Plain functions, as runMonthlyBilling:
// the BullMQ worker (src/worker.ts) only calls them, and the tests call them with a fixed `now`.
// Safe to run twice, or at the same time as a webhook or the Owner's check: syncOrder is.

// A webhook normally comes within seconds, so before this there's no point in asking.
const ASK_AFTER_MINUTES = 10;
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
  noAnswer: number; // Razorpay didn't answer, or wasn't asked because it hasn't been answering (piece 81); the next run asks again (piece 38d)
  rateLimited: number; // not checked: Razorpay is rate-limiting us, so the run stopped (38d)
  errors: number; // anything else: a bug. Only these fail the job
}

// Why the worker should fail this run's job, or null (piece 38d). As for refunds: Razorpay not
// answering or rate-limiting us is expected now and then, and the next run is the retry.
//
// No pause across runs here, unlike the refund poll: a payment is released 45 to 75 minutes after
// its order, and a roommate waiting to pay would wait longer. The 15-minute schedule is the
// backoff; a refund takes days anyway.
export function paymentPollProblem(run: ReconcileRun): string | null {
  return run.errors === 0
    ? null
    : `${run.errors} of ${run.checked} payment(s) hit an unexpected error (logged above)`;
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
    noAnswer: 0,
    rateLimited: 0,
    errors: 0,
  };
  // One at a time, each on its own: one that throws doesn't stop the others. Except a 429: every
  // further call would spend the limit tenants' checkouts need, so the run stops there.
  for (const [index, { id }] of payments.entries()) {
    try {
      const outcome = await syncOrder(id, {
        now,
        releaseAfterMinutes: CHECKOUT_MINUTES, // its window has closed by then
        actor: SYSTEM,
      });
      run[COUNT_KEY[outcome]] += 1;
    } catch (err) {
      // First: a GatewayPausedError is a GatewayBusyError too. Every further call would be refused
      // the same way, so the rest wait for the next run, when the breaker asks again by itself.
      if (err instanceof GatewayPausedError) {
        run.noAnswer += payments.length - index;
        console.warn(
          `${job}: Razorpay isn't answering, so ${payments.length - index} payment(s) weren't checked. The next run asks again.`,
        );
        break;
      }
      // The payment id only: no names or amounts in logs.
      if (err instanceof GatewayBusyError) {
        run.rateLimited = payments.length - index; // this one and the ones not asked
        console.warn(
          `${job}: couldn't check a payment: Razorpay is rate-limiting us. Stopped this run.`,
          {
            paymentId: id,
            notAsked: payments.length - index - 1,
          },
        );
        break;
      }
      if (err instanceof GatewayError) {
        run.noAnswer += 1;
        console.warn(
          `${job}: couldn't check a payment: Razorpay didn't answer. The next run asks again.`,
          {
            paymentId: id,
          },
        );
        continue;
      }
      run.errors += 1;
      console.error(`${job}: unexpected error while checking a payment`, {
        paymentId: id,
        error: errorMessage(err),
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
