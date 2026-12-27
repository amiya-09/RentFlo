import type { Prisma } from '../../../generated/prisma/client.js';
import { recordAudit } from '../../lib/audit.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { allocateNumber } from '../../lib/counter.js';
import { toDateOnly, todayIn } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import type { GatewayPayment } from '../../lib/razorpay.js';
import { undoIfNull } from '../../lib/savepoint.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { isOver } from '../invoices/invoices.rules.js';
import {
  lockTenantRecipient,
  queuePaymentNeedsAttention,
  queueReceipt,
} from '../notifications/notifications.queue.js';
import { distributePayment } from './payments.distribute.js';
import { markFailed } from './payments.fail.js';
import { lockPayment, readPayable, type OnlinePayment } from './payments.reads.js';
import { OPEN_DEPOSIT_STATUSES } from './payments.rules.js';

// Money Razorpay captured for one of our payments (piece 31b, ARCHITECTURE §3.3). The webhook,
// the poll, the browser's callback and the Owner's check all end here, so it doesn't matter
// who reports a capture, how often, or in what order: the first report applies it and the
// rest change nothing.
//
// Money that arrived is never refused. The invoice takes what it can, and the rest becomes
// lease credit, even if the payment had already failed or the invoice is closed.

// What Razorpay says it captured.
export interface RazorpayCapture {
  razorpayPaymentId: string; // pay_…
  orderId: string; // order_…
  amountPaise: number;
  currency: string;
  // When the tenant paid: the payment's created_at. Razorpay gives no time for the capture
  // itself, and this one is the same whether the webhook or the poll reports it.
  paidAt: Date;
}

// A captured payment as Razorpay describes it, as a report of money we got. `orderId` apart,
// because a GatewayPayment may have none and a report always does.
export function toCapture(payment: GatewayPayment, orderId: string): RazorpayCapture {
  return {
    razorpayPaymentId: payment.id,
    orderId,
    amountPaise: payment.amountPaise,
    currency: payment.currency,
    paidAt: payment.createdAt,
  };
}

export type CaptureOutcome =
  | {
      outcome: 'APPLIED';
      receiptNumber: string;
      appliedPaise: number; // what the invoice took; the rest became credit
    }
  | { outcome: 'ALREADY_APPLIED' }
  // Paid already, by a different Razorpay payment on the same order. Razorpay refunds the
  // second one itself; the caller should log it.
  | { outcome: 'OTHER_CAPTURE' }
  // Not applied, now or by any later report. `problem` is for the Owner.
  | { outcome: 'MISMATCH'; problem: string };

// Why this capture isn't the payment we asked for, or null when it is. The first difference
// only: an amount in another currency, or for another order, can't be compared with ours.
export function captureMismatch(
  payment: { razorpayOrderId: string | null; amountPaise: number },
  capture: RazorpayCapture,
): string | null {
  const { razorpayPaymentId: id, orderId, currency, amountPaise } = capture;
  if (orderId !== payment.razorpayOrderId) {
    return `Razorpay reports ${id} for order ${orderId}, but this payment's order is ${payment.razorpayOrderId}.`;
  }
  if (currency !== 'INR') {
    return `Razorpay reports ${id} captured in ${currency}, but this payment is in INR.`;
  }
  if (amountPaise !== payment.amountPaise) {
    return `Razorpay reports ${formatRupees(amountPaise)} captured as ${id}, but this payment is for ${formatRupees(payment.amountPaise)}.`;
  }
  return null;
}

// What an earlier report already settled, or null when there's still something to do.
function alreadyDecided(
  payment: OnlinePayment,
  capture: RazorpayCapture,
): Exclude<CaptureOutcome, { outcome: 'APPLIED' }> | null {
  // Flagged once, it stays unapplied, even if this report matches: the Owner may have
  // recorded the money by hand since. Payment_capture_problem backs this up.
  if (payment.captureProblem !== null) {
    return { outcome: 'MISMATCH', problem: payment.captureProblem };
  }
  if (payment.status === 'PENDING' || payment.status === 'FAILED') {
    return null;
  }
  return payment.razorpayPaymentId === capture.razorpayPaymentId
    ? { outcome: 'ALREADY_APPLIED' }
    : { outcome: 'OTHER_CAPTURE' };
}

// How much of the payment its invoice takes.
async function appliedPart(
  tx: Prisma.TransactionClient,
  payment: OnlinePayment,
): Promise<{ invoice: Awaited<ReturnType<typeof readPayable>>['invoice']; appliedPaise: number }> {
  // Its own reservation is left out: that is the money being applied.
  const { invoice, availablePaise } = await readPayable(tx, payment.invoice.id, {
    except: payment.id,
  });
  // A VOID or CLOSED invoice takes nothing (payInvoice would reopen it). Nor does a deposit
  // invoice once its deposit is being settled: payInvoice refuses one, and this can't refuse.
  // `end` closes that invoice, so it shouldn't be found, as in applyLeaseCredit.
  const deposit = payment.invoice.lease.deposit;
  const collecting =
    invoice.type !== 'DEPOSIT' || OPEN_DEPOSIT_STATUSES.some((open) => open === deposit?.status);
  const takes = !isOver(invoice.status) && collecting;
  return { invoice, appliedPaise: takes ? Math.min(payment.amountPaise, availablePaise) : 0 };
}

// Takes the caller's transaction: the webhook stores its event and does this together, or
// neither. The caller has found our payment (by order id).
//
// Locks: the Lease FOR UPDATE, the payer's User KEY SHARE (for the receipt email's row), then the
// RECEIPT Counter. Not the payer's Tenant, which
// recordPayment locks: that one inserts a row pointing at the payer, while this updates a row
// and leaves the payer column alone, so Postgres takes no lock there (race R-caparch).
export async function applyCapturedPayment(
  tx: Prisma.TransactionClient,
  paymentId: string,
  capture: RazorpayCapture,
  actor: Actor,
): Promise<CaptureOutcome> {
  const payment = await lockPayment(tx, paymentId);
  const decided = alreadyDecided(payment, capture);
  if (decided !== null) {
    return decided;
  }
  const { timezone } = await readBillingSettings(tx);
  const today = todayIn(timezone, new Date()); // after the lock (§1 "Today")

  const problem = captureMismatch(payment, capture);
  if (problem !== null) {
    await markFailed(tx, payment, {
      reason: problem,
      change: { captureProblem: problem },
      today,
      actor,
    });
    await queuePaymentNeedsAttention(
      tx,
      { id: payment.id, invoiceId: payment.invoice.id },
      'PROBLEM',
    );
    return { outcome: 'MISMATCH', problem };
  }

  const { invoice, appliedPaise } = await appliedPart(tx, payment);
  const paidOn = todayIn(timezone, capture.paidAt); // the Owner's day at that moment
  const recipient =
    payment.paidByTenantId === null ? null : await lockTenantRecipient(tx, payment.paidByTenantId);
  const receiptNumber = await undoIfNull(tx, async () => {
    // The LAST lock (counter.ts). The year it's recorded, as for offline payments.
    const number = await allocateNumber(tx, 'RECEIPT', today.getUTCFullYear());
    const { count } = await tx.payment.updateMany({
      where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] }, captureProblem: null },
      data: {
        status: 'SUCCEEDED',
        appliedPaise,
        razorpayPaymentId: capture.razorpayPaymentId,
        receiptNumber: number,
        paidOn,
        paidAt: capture.paidAt,
        failureReason: null, // it did go through; the audit row keeps what it said
      },
    });
    return count === 1 ? number : null;
  });
  if (receiptNumber === null) {
    // Somebody else finished this payment after we read it. The Lease lock makes that
    // impossible; this is the second layer. The number we took is given back (no gap), the
    // caller's own rows stay, and the answer is what they did. Never an error: Razorpay would
    // send the webhook again for a day.
    const now = alreadyDecided(await lockPayment(tx, paymentId), capture);
    return now ?? { outcome: 'ALREADY_APPLIED' };
  }

  const { deposit, credit, sweep } = await distributePayment(
    tx,
    invoice,
    { id: payment.id, amountPaise: payment.amountPaise, appliedPaise, occurredOn: paidOn },
    today,
  );
  await recordAudit(tx, {
    ...actor,
    action: 'PAYMENT_SUCCEEDED',
    entityType: 'PAYMENT',
    entityId: payment.id,
    // FAILED here means the money came late.
    before: { status: payment.status, failureReason: payment.failureReason },
    after: {
      status: 'SUCCEEDED',
      receiptNumber,
      razorpayPaymentId: capture.razorpayPaymentId,
      leaseId: invoice.leaseId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      amountPaise: payment.amountPaise,
      appliedPaise,
      paidOn: toDateOnly(paidOn),
      // The ledger rows this caused (SPEC rule 8), as recordPayment's.
      deposit,
      creditCreatedPaise: credit.createdPaise,
      creditApplied: credit.applied,
      creditSweep: sweep,
    },
  });
  const emailed = { id: payment.id, invoiceId: invoice.id };
  await queueReceipt(tx, emailed, recipient);
  if (appliedPaise < payment.amountPaise) {
    await queuePaymentNeedsAttention(tx, emailed, 'LATE'); // some became credit (isLateCapture)
  }
  return { outcome: 'APPLIED', receiptNumber, appliedPaise };
}
