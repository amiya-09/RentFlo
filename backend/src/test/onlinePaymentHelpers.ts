import { prisma } from '../lib/prisma.js';
import { fakeRazorpay } from './fakeRazorpay.js';
import { addPendingPayment } from './invoiceHelpers.js';
import { SYSTEM } from '../modules/invoices/invoices.issue.js';
import {
  applyCapturedPayment,
  type CaptureOutcome,
  type RazorpayCapture,
} from '../modules/payments/payments.capture.js';
import { failPendingPayment, type FailOutcome } from '../modules/payments/payments.fail.js';

// Finishing an online payment as the webhook and the poll will (pieces 32b and 34): each call
// in its own transaction, by SYSTEM.

export { SYSTEM };

// The Razorpay payment id captureOf uses, so a second report of one payment has the same one.
export function payIdOf(paymentId: string): string {
  return `pay_${paymentId}`;
}

// A capture that matches the payment, except for `change`.
export async function captureOf(
  paymentId: string,
  change: Partial<RazorpayCapture> = {},
): Promise<RazorpayCapture> {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  return {
    razorpayPaymentId: payIdOf(paymentId),
    orderId: payment.razorpayOrderId!, // every online payment has one (Payment_order)
    amountPaise: payment.amountPaise,
    currency: 'INR',
    paidAt: new Date(),
    ...change,
  };
}

export async function capture(
  paymentId: string,
  change: Partial<RazorpayCapture> = {},
): Promise<CaptureOutcome> {
  const report = await captureOf(paymentId, change);
  return prisma.$transaction((tx) => applyCapturedPayment(tx, paymentId, report, SYSTEM));
}

export async function fail(
  paymentId: string,
  reason = 'No payment within 30 minutes',
): Promise<FailOutcome> {
  return prisma.$transaction((tx) => failPendingPayment(tx, paymentId, { reason, actor: SYSTEM }));
}

// A PENDING payment whose order the fake Razorpay knows, created `ageMinutes` ago. The test
// file must swap in the fake (vi.mock('.../lib/razorpay.js')).
export async function addOnlineOrder(
  invoiceId: string,
  amountPaise: number,
  { ageMinutes = 0, payer }: { ageMinutes?: number; payer?: string } = {},
): Promise<{ id: string; orderId: string }> {
  const id = await addPendingPayment(invoiceId, amountPaise, payer);
  const { razorpayOrderId } = await prisma.payment.update({
    where: { id },
    data: { createdAt: new Date(Date.now() - ageMinutes * 60_000) },
  });
  fakeRazorpay.addOrder(razorpayOrderId!, amountPaise);
  return { id, orderId: razorpayOrderId! };
}

// Every row that holds or explains money, whole, so a test can say "nothing changed".
export async function moneyRows() {
  const orderBy = { id: 'asc' } as const;
  return {
    payments: await prisma.payment.findMany({ orderBy }),
    invoices: await prisma.invoice.findMany({ orderBy }),
    leases: await prisma.lease.findMany({ orderBy }),
    deposits: await prisma.deposit.findMany({ orderBy }),
    depositRows: await prisma.depositTransaction.findMany({ orderBy }),
    creditRows: await prisma.creditTransaction.findMany({ orderBy }),
    counters: await prisma.counter.findMany({ orderBy: { key: 'asc' } }),
    audits: await prisma.auditLog.findMany({ orderBy }),
  };
}
