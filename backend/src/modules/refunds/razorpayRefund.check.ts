import type { RazorpayRefundState } from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { getDeposit } from '../deposits/deposits.service.js';
import type { DepositDetail } from '../deposits/deposits.views.js';
import { getLease, type LeaseDetail } from '../leases/leases.service.js';
import { getPaymentItem } from '../payments/payments.service.js';
import type { PaymentListItem } from '../payments/payments.views.js';
import { syncRazorpayRefund } from './razorpayRefund.sync.js';

// POST /razorpay-refunds/:id/check (piece 38b): the Owner asks Razorpay now instead of waiting
// for the webhook or the poll. As POST /payments/:id/check (34b).

export interface RazorpayRefundView {
  id: string;
  number: string | null; // the refund's RFD-…; null for a capture problem (no money left our books)
  state: RazorpayRefundState;
  amountPaise: number;
  sourcePaymentId: string; // the online payment it goes back through
  razorpayRefundId: string | null; // rfnd_…, for finding it in Razorpay's dashboard
  failureReason: string | null; // Razorpay's words, on FAILED
  // A deposit refund that failed after the deposit was SETTLED: the money is the lease's credit
  // now, not the deposit's.
  returnedAsCredit: boolean;
  requestedAt: Date;
  processedAt: Date | null;
  failedAt: Date | null;
}

// Where the refund's money is, so the screen that asked can redraw without another call.
// `problem`: Razorpay's answer can't be true of this refund; nothing changed, and the Owner
// should look in Razorpay's dashboard.
export type RazorpayRefundCheck = { razorpayRefund: RazorpayRefundView; problem: string | null } & (
  | { kind: 'DEPOSIT'; deposit: DepositDetail }
  | { kind: 'CREDIT'; lease: LeaseDetail }
  | { kind: 'CAPTURE_PROBLEM'; payment: PaymentListItem }
);

export async function readRazorpayRefundView(refundId: string) {
  const row = await prisma.razorpayRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: {
      id: true,
      state: true,
      amountPaise: true,
      paymentId: true,
      razorpayRefundId: true,
      failureReason: true,
      returnCreditTransactionId: true,
      requestedAt: true,
      processedAt: true,
      failedAt: true,
      depositRefund: { select: { number: true, depositId: true } },
      creditRefund: { select: { number: true, leaseId: true } },
    },
  });
  const view: RazorpayRefundView = {
    id: row.id,
    number: row.depositRefund?.number ?? row.creditRefund?.number ?? null,
    state: row.state,
    amountPaise: row.amountPaise,
    sourcePaymentId: row.paymentId,
    razorpayRefundId: row.razorpayRefundId,
    failureReason: row.failureReason,
    returnedAsCredit: row.returnCreditTransactionId !== null,
    requestedAt: row.requestedAt,
    processedAt: row.processedAt,
    failedAt: row.failedAt,
  };
  return { row, view };
}

export async function checkRazorpayRefund(
  refundId: string,
  claims: AccessTokenClaims,
  ip: string,
): Promise<RazorpayRefundCheck> {
  const found = await prisma.razorpayRefund.findUnique({
    where: { id: refundId },
    select: { id: true },
  });
  if (found === null) {
    throw notFound('Refund');
  }

  // Razorpay not answering is a 502 (GatewayError), and nothing changed.
  const outcome = await syncRazorpayRefund(refundId, {
    now: new Date(),
    actor: { actorType: claims.role, actorUserId: claims.userId, ip },
  });
  const problem = outcome.outcome === 'CONFLICT' ? outcome.problem : null;

  // What's stored now, not what this check did: right also when a webhook finished it first.
  const { row, view } = await readRazorpayRefundView(refundId);
  const base = { razorpayRefund: view, problem };
  if (row.depositRefund !== null) {
    return { ...base, kind: 'DEPOSIT', deposit: await getDeposit(row.depositRefund.depositId) };
  }
  if (row.creditRefund !== null) {
    return { ...base, kind: 'CREDIT', lease: await getLease(row.creditRefund.leaseId) };
  }
  return { ...base, kind: 'CAPTURE_PROBLEM', payment: await getPaymentItem(row.paymentId) };
}
