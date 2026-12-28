import { Router } from 'express';
import { limitGatewayChecks } from '../../middleware/limitPerUser.js';
import { requireAuth, requireRole } from '../../middleware/requireAuth.js';
import {
  checkRazorpayRefundHandler,
  listRazorpayRefundsHandler,
} from './razorpayRefunds.controller.js';

// Mounted at /api/v1/razorpay-refunds (app.ts). Owner-only, guarded on the whole router. The
// refunds themselves are made on the deposit and lease-credit routes (piece 38c).
export const razorpayRefundsRouter = Router();

razorpayRefundsRouter.use(requireAuth, requireRole('OWNER'));

razorpayRefundsRouter.get('/', listRazorpayRefundsHandler);
razorpayRefundsRouter.post('/:id/check', limitGatewayChecks, checkRazorpayRefundHandler);
