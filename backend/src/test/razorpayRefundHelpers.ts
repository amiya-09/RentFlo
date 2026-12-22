import { expect } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';
import {
  finishRazorpayRefund,
  type FinishOutcome,
  type RefundReport,
} from '../modules/refunds/razorpayRefund.finish.js';
import { DECEMBER, DEPOSIT, settlementLease, type SettlementScenario } from './depositHelpers.js';
import { addPendingPayment } from './invoiceHelpers.js';
import { SYSTEM, capture, payIdOf } from './onlinePaymentHelpers.js';

// Refunds through Razorpay before anything can start one (piece 38a). The endpoints come in
// 38c; until then a test writes the refund as 38c will: 27c's refund through the API, then made
// a RAZORPAY one with its RazorpayRefund row. So the numbers, the caps and the balances are
// the ones the app really writes.

type RazorpayRefundRow = Prisma.RazorpayRefundUncheckedCreateInput;

// Priya's lease from depositHelpers, with December (₹17,000) paid online by her: the payment a
// refund through Razorpay goes back through. `sourceId` is that payment.
export async function onlineLease(scenario: Omit<SettlementScenario, 'decemberPaid'> = {}) {
  const s = await settlementLease({ ...scenario, decemberPaid: false });
  const sourceId = await addPendingPayment(s.december, DECEMBER, s.priya);
  expect((await capture(sourceId)).outcome).toBe('APPLIED');
  return { ...s, sourceId };
}

// The refund `res` answered for (POST /deposits/:id/refunds or /leases/:id/credit/refunds),
// made a refund through `sourceId`. Returns the RazorpayRefund's id.
export async function throughRazorpay(
  ledger: 'DEPOSIT' | 'CREDIT',
  res: { status: number; body: { refundId: string } },
  sourceId: string,
  change: Partial<RazorpayRefundRow> = {},
): Promise<string> {
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const where = { id: res.body.refundId };
  const data = { refundMethod: 'RAZORPAY', reference: null } as const; // the rfnd_… id lives on RazorpayRefund
  const { amountPaise } =
    ledger === 'DEPOSIT'
      ? await prisma.depositTransaction.update({ where, data })
      : await prisma.creditTransaction.update({ where, data });
  const link =
    ledger === 'DEPOSIT'
      ? { depositTransactionId: res.body.refundId }
      : { creditTransactionId: res.body.refundId };
  const { id } = await prisma.razorpayRefund.create({
    data: {
      paymentId: sourceId,
      razorpayPaymentId: payIdOf(sourceId),
      amountPaise: -amountPaise,
      ...link,
      ...change,
    },
  });
  return id;
}

// An online payment for `amountPaise` on `invoiceId` that Razorpay reported captured for ₹1,000
// less, so it's FAILED with a captureProblem, and a refund of the money Razorpay holds.
export async function captureProblemRefund(
  invoiceId: string,
  amountPaise: number,
  change: Partial<RazorpayRefundRow> = {},
): Promise<{ paymentId: string; refundId: string }> {
  const paymentId = await addPendingPayment(invoiceId, amountPaise);
  const captured = amountPaise - 100_000;
  expect((await capture(paymentId, { amountPaise: captured })).outcome).toBe('MISMATCH');
  const { id } = await prisma.razorpayRefund.create({
    data: { paymentId, razorpayPaymentId: payIdOf(paymentId), amountPaise: captured, ...change },
  });
  return { paymentId, refundId: id };
}

// A lease whose deposit is being settled, with ₹10,000 of it refunded through Priya's online
// December payment. `ledgerId` is the deposit's REFUND row.
export async function depositRefund() {
  const s = await onlineLease();
  await s.end();
  const res = await s.refund(1_000_000);
  const id = await throughRazorpay('DEPOSIT', res, s.sourceId);
  return { s, id, ledgerId: res.body.refundId as string };
}

// A settled lease with ₹3,000 of late credit, all of it refunded through Razorpay. `ledgerId`
// is the credit's REFUND row.
export async function creditRefund() {
  const s = await onlineLease();
  await s.end();
  expect((await s.refund(DEPOSIT)).status).toBe(201);
  expect((await s.settle()).status).toBe(200);
  await s.creditNote(s.november, 300_000);
  const res = await s.refundCredit(300_000);
  const id = await throughRazorpay('CREDIT', res, s.sourceId);
  return { s, id, ledgerId: res.body.refundId as string };
}

// What the webhook, the poll and the request itself will do with Razorpay's answer: finish it
// in a transaction of its own, by SYSTEM.
export function finish(refundId: string, report: RefundReport): Promise<FinishOutcome> {
  return prisma.$transaction((tx) => finishRazorpayRefund(tx, refundId, report, SYSTEM));
}

export function razorpayRefundOf(refundId: string) {
  return prisma.razorpayRefund.findUniqueOrThrow({ where: { id: refundId } });
}
