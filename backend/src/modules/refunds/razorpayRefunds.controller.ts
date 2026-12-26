import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { refundCaptureProblem } from './captureProblemRefund.js';
import { checkRazorpayRefund } from './razorpayRefund.check.js';
import { listRazorpayRefunds } from './razorpayRefund.list.js';
import { listRazorpayRefundsQuerySchema } from './refunds.schemas.js';

// GET /razorpay-refunds. 200 { items, nextCursor }, newest first.
export async function listRazorpayRefundsHandler(req: Request, res: Response): Promise<void> {
  const query = listRazorpayRefundsQuerySchema.parse(req.query);
  res.status(200).json(await listRazorpayRefunds(query));
}

// POST /razorpay-refunds/:id/check, no body. 200 { kind, razorpayRefund, problem, and the
// deposit, lease or payment it came from }.
export async function checkRazorpayRefundHandler(req: Request, res: Response): Promise<void> {
  const refundId = parseIdParam(req.params, 'Refund');
  res.status(200).json(await checkRazorpayRefund(refundId, getAuth(req), clientIp(req)));
}

// POST /payments/:id/refund-capture-problem, no body (on the payments router). 201 { payment,
// razorpayRefund, warnings }.
export async function refundCaptureProblemHandler(req: Request, res: Response): Promise<void> {
  const paymentId = parseIdParam(req.params, 'Payment');
  res.status(201).json(await refundCaptureProblem(paymentId, getAuth(req), clientIp(req)));
}
