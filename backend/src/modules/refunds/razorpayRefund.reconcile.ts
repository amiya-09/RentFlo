import { prisma } from '../../lib/prisma.js';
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
  checked: number;
  pending: number;
  processed: number;
  failed: number; // Razorpay refused or failed it, and our books undid it
  unchanged: number;
  conflicts: number; // Razorpay's answer can't be true of our row: logged, nothing changed
  errors: number; // threw (Razorpay didn't answer); the next run tries again
}

export async function reconcileRazorpayRefunds(now: Date): Promise<RefundPollRun> {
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
    errors: 0,
  };
  // One at a time, each on its own: one that throws doesn't stop the others.
  for (const { id } of refunds) {
    try {
      const { outcome } = await syncRazorpayRefund(id, { now, actor: SYSTEM });
      run[COUNT_KEY[outcome]] += 1;
    } catch (err) {
      run.errors += 1;
      console.error('Refund poll: refund failed', {
        refundId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (run.checked > 0) {
    console.log('Refund poll', run);
  }
  return run;
}
