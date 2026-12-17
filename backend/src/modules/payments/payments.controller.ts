import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { recordPayment } from './payments.record.js';
import { listPaymentsQuerySchema, recordPaymentBodySchema } from './payments.schemas.js';
import { listPayments } from './payments.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// POST /invoices/:id/payments. 201 { payment, invoice, created: true, credit } when it's
// recorded now; 200 { …, created: false, credit: null } when this requestId already was.
export async function recordPaymentHandler(req: Request, res: Response): Promise<void> {
  const invoiceId = parseIdParam(req.params, 'Invoice');
  const body = recordPaymentBodySchema.parse(req.body);
  const result = await recordPayment(invoiceId, body, getAuth(req), clientIp(req));
  res.status(result.created ? 201 : 200).json(result);
}

// GET /payments. 200 { items, nextCursor }, newest first.
export async function listPaymentsHandler(req: Request, res: Response): Promise<void> {
  const query = listPaymentsQuerySchema.parse(req.query);
  res.status(200).json(await listPayments(query));
}
