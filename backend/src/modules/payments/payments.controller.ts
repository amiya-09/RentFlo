import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { getMyPayment, listMyPayments } from './myPayments.service.js';
import { checkPayment } from './payments.check.js';
import { startCheckout } from './payments.checkout.js';
import { getMyReceipt, getReceipt, type Receipt } from './payments.receipt.js';
import { recordPayment } from './payments.record.js';
import { resolveCaptureProblem } from './payments.resolve.js';
import { reversePayment } from './payments.reverse.js';
import {
  listMyPaymentsQuerySchema,
  listPaymentsQuerySchema,
  recordPaymentBodySchema,
  resolveCaptureProblemBodySchema,
  reversePaymentBodySchema,
  startCheckoutBodySchema,
  verifyCheckoutBodySchema,
} from './payments.schemas.js';
import { listPayments } from './payments.service.js';
import { verifyCheckout } from './payments.verify.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// POST /invoices/:id/payments. 201 { payment, invoice, created: true, credit } when it's
// recorded now; 200 { …, created: false, credit: null } when this requestId already was.
export async function recordPaymentHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = recordPaymentBodySchema.parse(req.body);
  const result = await recordPayment(invoiceId, body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// POST /payments/:id/reverse. 200 { payment, invoice, credit }.
export async function reversePaymentHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  const body = reversePaymentBodySchema.parse(req.body);
  res.status(200).json(await reversePayment(paymentId, body, getAuth(req), clientIp(req)));
}

// POST /payments/:id/check, no body. 200 { outcome, payment, invoice, releasableAt }.
export async function checkPaymentHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  res.status(200).json(await checkPayment(paymentId, getAuth(req), clientIp(req)));
}

// POST /payments/:id/resolve-capture-problem. 200 { payment }.
export async function resolveCaptureProblemHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  const body = resolveCaptureProblemBodySchema.parse(req.body);
  res.status(200).json(await resolveCaptureProblem(paymentId, body, getAuth(req), clientIp(req)));
}

// GET /payments. 200 { items, nextCursor }, newest first.
export async function listPaymentsHandler(req: Request, res: Response): Promise<void> {
  const query = listPaymentsQuerySchema.parse(req.query);
  res.status(200).json(await listPayments(query));
}

// A download, not JSON. `number` is ours (RCPT-2026-000045), so it's safe in a header as it is.
// no-store: it's personal, and the payment may be reversed before the next download.
function sendReceipt(res: Response, { number, pdf }: Receipt): void {
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${number}.pdf"`,
      'Cache-Control': 'no-store',
    })
    .send(pdf);
}

// GET /payments/:id/receipt. 200 with the PDF; 404 when this payment has no receipt.
export async function getReceiptHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  sendReceipt(res, await getReceipt(paymentId));
}

// ── The tenant portal (/me/payments, /me/invoices/:id/pay) ──

// POST /me/invoices/:id/pay. 201 with what Razorpay's window needs; 200 and created: false when
// this tenant already had an order for the same amount.
export async function startCheckoutHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = startCheckoutBodySchema.parse(req.body);
  const checkout = await startCheckout(
    getTenantId(req),
    invoiceId,
    body,
    getAuth(req),
    clientIp(req),
  );
  res.status(checkout.created ? 201 : 200).json(checkout);
}

// POST /me/payments/:id/verify. 200 { outcome, payment, invoice }; safe to call again.
export async function verifyCheckoutHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  const body = verifyCheckoutBodySchema.parse(req.body);
  res
    .status(200)
    .json(await verifyCheckout(getTenantId(req), paymentId, body, getAuth(req), clientIp(req)));
}

// 200 { items, nextCursor }, newest first: every payment on the tenant's own leases.
export async function listMyPaymentsHandler(req: Request, res: Response): Promise<void> {
  const query = listMyPaymentsQuerySchema.parse(req.query);
  res.status(200).json(await listMyPayments(getTenantId(req), query));
}

// 200 { payment }. A malformed id is a 404, like any payment the tenant can't see.
export async function getMyPaymentHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  res.status(200).json({ payment: await getMyPayment(getTenantId(req), paymentId) });
}

// GET /me/payments/:id/receipt. The same PDF as the Owner's, for any member of the lease.
export async function getMyReceiptHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  sendReceipt(res, await getMyReceipt(getTenantId(req), paymentId));
}
