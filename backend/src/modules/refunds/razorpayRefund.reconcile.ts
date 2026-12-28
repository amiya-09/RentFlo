import { GatewayBusyError, GatewayError, GatewayPausedError } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { errorMessage } from '../../lib/safeError.js';
import { SYSTEM } from '../invoices/invoices.issue.js';
import type { FinishOutcome } from './razorpayRefund.finish.js';
import { RESEND_AFTER_MINUTES, syncRazorpayRefund } from './razorpayRefund.sync.js';

// The refund poll (piece 38b; ARCHITECTURE §4.2), every 15 minutes in the worker. A plain
// function, as reconcilePending: the tests call it with a fixed `now`. Safe to run twice, or
// at the same time as a webhook or the Owner's check.

// A refund takes Razorpay 3 to 5 working days, and the webhook normally says when. Asking
// sooner than this would mostly hear "pending" again.
const ASK_PENDING_AFTER_MINUTES = 60;

const MINUTE = 60_000;

const COUNT_KEY = {
  PENDING: 'pending',
  PROCESSED: 'processed',
  FAILED: 'failed',
  UNCHANGED: 'unchanged',
  CONFLICT: 'conflicts',
} as const satisfies Record<FinishOutcome['outcome'], string>;

export interface RefundPollRun {
  checked: number; // refunds due this run, asked or not
  pending: number;
  processed: number;
  failed: number; // Razorpay refused or failed it, and our books undid it
  unchanged: number;
  conflicts: number; // Razorpay's answer can't be true of our row: logged, nothing changed
  noAnswer: number; // Razorpay didn't answer, or wasn't asked because it hasn't been answering (piece 81); the next run asks again (piece 38d)
  rateLimited: number; // not checked: Razorpay is rate-limiting us, so the run stopped or paused (38d)
  errors: number; // anything else: a bug. Only these fail the job
  pausedUntil: Date | null; // set when this run met a 429 or was skipped because of one
}

// Backing off when Razorpay answers 429 (piece 38d; ARCHITECTURE §4.2). Razorpay's docs ask for
// exponential or stepped backoff and promise no Retry-After. Our account's limit is shared with
// tenants' checkouts, so the poll mustn't spend it.
//
// Kept in the worker's memory, not in Redis or the database: a restart forgets it, which costs
// one call at most. The Owner's check and a new refund's own send don't look at it: each is one
// call, with a person waiting.
export interface RefundPollState {
  pausedUntil: Date | null;
  streak: number; // runs in a row that met a 429
  noAnswerSince: Map<string, Date>; // refund id → the first run Razorpay didn't answer about it
}

export function newRefundPollState(): RefundPollState {
  return { pausedUntil: null, streak: 0, noAnswerSince: new Map() };
}

// After the 1st rate-limited run in a row, the next scheduled run goes ahead; after the 2nd, one
// run is skipped; from the 3rd, an hour. Longer if Razorpay's Retry-After says so, never above
// an hour.
const PAUSE_STEPS_MINUTES = [15, 30, 60];
const MAX_PAUSE_MINUTES = 60;
// The schedule starts each run a little late, and not always by the same amount. A run due just
// as the pause ends goes ahead.
const SCHEDULE_SLACK_MS = 60_000;
// From here on it's an outage, not a blip, and it's logged as an error: those runs don't fail the
// job any more, so nothing else would say so.
const LOUD_AFTER_STREAK = 4;
const LOUD_AFTER_MINUTES = 60;

function pauseMinutes(streak: number, retryAfterSeconds: number): number {
  const step = PAUSE_STEPS_MINUTES[Math.min(streak, PAUSE_STEPS_MINUTES.length) - 1]!;
  return Math.min(MAX_PAUSE_MINUTES, Math.max(step, Math.ceil(retryAfterSeconds / 60)));
}

// Why the worker should fail this run's job, or null. Razorpay not answering or rate-limiting us
// is expected now and then, and the next run is the retry: the summary line and the warnings say
// so, and the error lines above take over when it lasts.
export function refundPollProblem(run: RefundPollRun): string | null {
  return run.errors === 0
    ? null
    : `${run.errors} of ${run.checked} refund(s) hit an unexpected error (logged above)`;
}

export async function reconcileRazorpayRefunds(
  now: Date,
  state: RefundPollState = newRefundPollState(),
): Promise<RefundPollRun> {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE);
  const refunds = await prisma.razorpayRefund.findMany({
    where: {
      OR: [
        { state: 'REQUESTED', requestedAt: { lt: ago(RESEND_AFTER_MINUTES) } },
        { state: 'PENDING', requestedAt: { lt: ago(ASK_PENDING_AFTER_MINUTES) } },
      ],
    },
    select: { id: true },
    orderBy: { requestedAt: 'asc' },
  });
  const run: RefundPollRun = {
    checked: refunds.length,
    pending: 0,
    processed: 0,
    failed: 0,
    unchanged: 0,
    conflicts: 0,
    noAnswer: 0,
    rateLimited: 0,
    errors: 0,
    pausedUntil: null,
  };
  const due = new Set(refunds.map(({ id }) => id));
  for (const id of state.noAnswerSince.keys()) {
    if (!due.has(id)) {
      state.noAnswerSince.delete(id); // finished meanwhile, by the webhook or the Owner's check
    }
  }
  if (refunds.length === 0) {
    // Nothing asked, so nothing to back off from. Forgetting the streak keeps a 429 days later
    // from being called an hour-long outage.
    Object.assign(state, newRefundPollState());
    return run;
  }

  if (
    state.pausedUntil !== null &&
    now.getTime() < state.pausedUntil.getTime() - SCHEDULE_SLACK_MS
  ) {
    run.rateLimited = refunds.length;
    run.pausedUntil = state.pausedUntil;
    console.warn(
      `Refund poll paused until ${state.pausedUntil.toISOString()}: Razorpay is rate-limiting us.`,
      { waiting: refunds.length },
    );
    console.log('Refund poll', run);
    return run;
  }

  // One at a time, each on its own: one that throws doesn't stop the others. Except a 429: every
  // further call would spend the same limit, so the run stops there.
  let busy: GatewayBusyError | null = null;
  for (const [index, { id }] of refunds.entries()) {
    try {
      const { outcome } = await syncRazorpayRefund(id, { now, actor: SYSTEM });
      run[COUNT_KEY[outcome]] += 1;
      state.noAnswerSince.delete(id);
    } catch (err) {
      // First: a GatewayPausedError is a GatewayBusyError too, but it's our circuit breaker and not
      // a 429, so there's nothing to back off from: the next run asks again (piece 81).
      if (err instanceof GatewayPausedError) {
        const waiting = refunds.slice(index);
        run.noAnswer += waiting.length;
        for (const refund of waiting) {
          if (!state.noAnswerSince.has(refund.id)) {
            state.noAnswerSince.set(refund.id, now);
          }
        }
        console.warn(
          `Refund poll: Razorpay isn't answering, so ${waiting.length} refund(s) weren't checked. The next run asks again.`,
        );
        break;
      }
      if (err instanceof GatewayBusyError) {
        busy = err;
        run.rateLimited = refunds.length - index; // this one and the ones not asked
        console.warn(
          "Refund poll: couldn't check a refund: Razorpay is rate-limiting us. Stopped this run.",
          {
            refundId: id,
            notAsked: refunds.length - index - 1,
          },
        );
        break;
      }
      if (err instanceof GatewayError) {
        run.noAnswer += 1;
        if (!state.noAnswerSince.has(id)) {
          state.noAnswerSince.set(id, now);
        }
        console.warn(
          "Refund poll: couldn't check a refund: Razorpay didn't answer. The next run asks again.",
          {
            refundId: id,
          },
        );
        continue;
      }
      run.errors += 1;
      console.error('Refund poll: unexpected error while checking a refund', {
        refundId: id,
        error: errorMessage(err),
      });
    }
  }

  if (busy === null) {
    state.streak = 0;
    state.pausedUntil = null;
  } else {
    state.streak += 1;
    const minutes = pauseMinutes(state.streak, busy.retryAfterSeconds);
    state.pausedUntil = new Date(now.getTime() + minutes * MINUTE);
    run.pausedUntil = state.pausedUntil;
    if (state.streak >= LOUD_AFTER_STREAK) {
      console.error(
        `Refund poll has been rate-limited by Razorpay for over an hour; ${refunds.length} refund(s) waiting`,
      );
    }
  }
  const unanswered = [...state.noAnswerSince]
    .filter(([, since]) => now.getTime() - since.getTime() >= LOUD_AFTER_MINUTES * MINUTE)
    .map(([id]) => id);
  if (unanswered.length > 0) {
    console.error(
      `Refund poll: Razorpay hasn't answered about ${unanswered.length} refund(s) for over an hour`,
      { refundIds: unanswered },
    );
  }

  console.log('Refund poll', run);
  return run;
}
