import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound } from '../../lib/AppError.js';
import { prisma } from '../../lib/prisma.js';
import { myPaymentWhere } from './myPayments.service.js';
import { receiptData, receiptSelect } from './payments.receipt.data.js';
import { renderReceipt } from './payments.receipt.draw.js';

// GET /payments/:id/receipt and /me/payments/:id/receipt (piece 36). Built each time and never
// stored: everything on it is in the payment, which doesn't change, and a payment reversed since
// the last download must say so.

export interface Receipt {
  number: string;
  pdf: Buffer;
}

async function receiptOf(where: Prisma.PaymentWhereInput): Promise<Receipt> {
  const payment = await prisma.payment.findFirst({ where, select: receiptSelect });
  if (!payment) {
    throw notFound('Payment');
  }
  // The number is the rule: money that arrived has one, and nothing else does (§2.4). Checking
  // the status or method as well would be a second rule that could disagree with it.
  const { receiptNumber } = payment;
  if (receiptNumber === null) {
    throw notFound('Receipt');
  }
  const settings = await prisma.appSettings.findUnique({
    where: { id: 1 },
    select: { businessName: true, businessAddress: true, timezone: true },
  });
  if (!settings) {
    // Only before the seed has run. A receipt that doesn't say who received the money is
    // worthless, so this is a 500, not a default.
    throw new Error('No settings row, so a receipt has no business name. Run npm run db:seed.');
  }
  const data = receiptData({ ...payment, receiptNumber }, settings);
  return { number: receiptNumber, pdf: await renderReceipt(data) };
}

export function getReceipt(paymentId: string): Promise<Receipt> {
  return receiptOf({ id: paymentId });
}

// Every member of the payment's lease, whoever paid, as GET /me/payments/:id.
export function getMyReceipt(tenantId: string, paymentId: string): Promise<Receipt> {
  return receiptOf({ AND: [{ id: paymentId }, myPaymentWhere(tenantId)] });
}
