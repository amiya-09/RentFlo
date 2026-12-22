import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { checkRazorpayRefund } from './razorpayRefund.check.js';

// POST /razorpay-refunds/:id/check, no body. 200 { kind, razorpayRefund, problem, and the
// deposit, lease or payment it came from }.
export async function checkRazorpayRefundHandler(req: Request, res: Response): Promise<void> {
  const refundId = parseIdParam(req.params, 'Refund');
  res.status(200).json(await checkRazorpayRefund(refundId, getAuth(req), clientIp(req)));
}
